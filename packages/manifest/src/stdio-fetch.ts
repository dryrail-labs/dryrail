import { spawn } from "node:child_process";
import { ManifestError } from "./errors.js";

const DEFAULT_STDIO_TIMEOUT_MS = 10_000;
const MCP_STDIO_PROTOCOL_VERSION = "2026-07-28";
const MAX_PAGINATION_PAGES = 20;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Splits a command string into executable and arguments, honoring single/double quotes and escapes.
 */
export function parseStdioCommand(commandString: string): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < commandString.length; i++) {
    const ch = commandString[i];
    if (ch === undefined) continue;

    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      inToken = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (escaped || inSingle || inDouble) {
    throw new ManifestError(
      "BW_MANIFEST_INVALID",
      "Unterminated quote or escape sequence in --stdio command.",
    );
  }
  if (inToken) {
    tokens.push(current);
  }
  const [command, ...args] = tokens;
  if (command === undefined || command.length === 0) {
    throw new ManifestError("BW_MANIFEST_INVALID", "Empty --stdio command.");
  }
  return { command, args };
}

/**
 * Spawns a local MCP server over stdio, performs `initialize` + `notifications/initialized` + `tools/list`,
 * enforces a strict timeout, and terminates the child process cleanly.
 */
export async function fetchMcpToolsListStdio(
  commandString: string,
  options?: {
    readonly timeoutMs?: number;
    readonly env?: Readonly<Record<string, string>>;
  },
): Promise<readonly unknown[]> {
  const { command, args } = parseStdioCommand(commandString);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STDIO_TIMEOUT_MS;

  return new Promise<readonly unknown[]>((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      ...(options?.env !== undefined ? { env: { ...process.env, ...options.env } } : {}),
    });

    let settled = false;
    let rawBuffer = Buffer.alloc(0);
    let stderrTail = "";
    let initialized = false;
    let nextToolsReqId = 2;
    let pagesFetched = 0;
    const collectedTools: unknown[] = [];

    const cleanup = () => {
      clearTimeout(timer);
      if (!child.killed) {
        child.kill("SIGTERM");
        const forceKill = setTimeout(() => {
          if (!child.killed) {
            child.kill("SIGKILL");
          }
        }, 500);
        forceKill.unref();
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (tools: readonly unknown[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tools);
    };

    const timer = setTimeout(() => {
      fail(
        new ManifestError(
          "BW_MANIFEST_INVALID",
          `Stdio MCP server timed out after ${String(timeoutMs)} ms while awaiting tools/list.`,
        ),
      );
    }, timeoutMs);
    timer.unref();

    const sendRpc = (payload: Record<string, unknown>) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      }
    };

    const handleRpcMessage = (msg: unknown) => {
      if (!isPlainRecord(msg)) return;
      const id = msg["id"];
      if (id === 1 && !initialized) {
        if (isPlainRecord(msg["error"])) {
          const errMsg =
            typeof msg["error"]["message"] === "string"
              ? msg["error"]["message"]
              : "MCP initialize error.";
          fail(new ManifestError("BW_MANIFEST_INVALID", `MCP stdio initialize failed: ${errMsg}`));
          return;
        }
        initialized = true;
        sendRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
        sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        return;
      }
      if (id === nextToolsReqId) {
        if (isPlainRecord(msg["error"])) {
          const errMsg =
            typeof msg["error"]["message"] === "string"
              ? msg["error"]["message"]
              : "MCP tools/list error.";
          fail(new ManifestError("BW_MANIFEST_INVALID", `MCP stdio tools/list failed: ${errMsg}`));
          return;
        }
        if (!isPlainRecord(msg["result"]) || !Array.isArray(msg["result"]["tools"])) {
          fail(
            new ManifestError(
              "BW_MANIFEST_INVALID",
              "MCP stdio tools/list response is missing result.tools array.",
            ),
          );
          return;
        }
        collectedTools.push(...msg["result"]["tools"]);
        pagesFetched += 1;
        const nextCursor =
          typeof msg["result"]["nextCursor"] === "string" && msg["result"]["nextCursor"].length > 0
            ? msg["result"]["nextCursor"]
            : undefined;
        if (nextCursor !== undefined && pagesFetched < MAX_PAGINATION_PAGES) {
          nextToolsReqId += 1;
          sendRpc({
            jsonrpc: "2.0",
            id: nextToolsReqId,
            method: "tools/list",
            params: { cursor: nextCursor },
          });
          return;
        }
        succeed(collectedTools);
      }
    };

    const processBuffer = () => {
      // Handle Content-Length framing if emitted, otherwise newline-delimited JSON-RPC.
      while (rawBuffer.length > 0) {
        // Trim leading ASCII whitespace only when checking for Content-Length header.
        let nonWs = 0;
        while (nonWs < rawBuffer.length) {
          const byte = rawBuffer[nonWs];
          if (byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a) {
            nonWs += 1;
          } else {
            break;
          }
        }
        const startsContentLength =
          rawBuffer.subarray(nonWs, nonWs + 15).toString("ascii") === "Content-Length:";

        if (startsContentLength) {
          const headerEnd = rawBuffer.indexOf("\r\n\r\n", nonWs);
          if (headerEnd === -1) return;
          const headerBlock = rawBuffer.subarray(nonWs, headerEnd).toString("ascii");
          const match = /Content-Length:\s*(\d+)/i.exec(headerBlock);
          if (!match) {
            fail(
              new ManifestError(
                "BW_MANIFEST_INVALID",
                "Malformed MCP stdio Content-Length header.",
              ),
            );
            return;
          }
          const len = Number.parseInt(match[1] ?? "0", 10);
          const bodyStart = headerEnd + 4;
          if (rawBuffer.length - bodyStart < len) return;
          const msgText = rawBuffer.subarray(bodyStart, bodyStart + len).toString("utf8");
          rawBuffer = rawBuffer.subarray(bodyStart + len);
          try {
            handleRpcMessage(JSON.parse(msgText) as unknown);
          } catch {
            // Ignore non-JSON frame.
          }
          continue;
        }

        const newlineIdx = rawBuffer.indexOf(0x0a);
        if (newlineIdx === -1) return;
        const line = rawBuffer.subarray(0, newlineIdx).toString("utf8").trim();
        rawBuffer = rawBuffer.subarray(newlineIdx + 1);
        if (line.length === 0 || !line.startsWith("{")) continue;
        try {
          handleRpcMessage(JSON.parse(line) as unknown);
        } catch {
          // Ignore non-JSON log lines on stdout.
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      rawBuffer = Buffer.concat([rawBuffer, buf]);
      processBuffer();
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-512);
    });

    child.on("error", (err) => {
      fail(
        new ManifestError(
          "BW_MANIFEST_INVALID",
          `Failed to spawn stdio MCP server "${command}": ${err.message}`,
        ),
      );
    });

    child.on("close", (code) => {
      if (!settled) {
        const detail = stderrTail.trim().length > 0 ? ` (${stderrTail.trim()})` : "";
        fail(
          new ManifestError(
            "BW_MANIFEST_INVALID",
            `Stdio MCP server exited with code ${String(code)} before returning tools/list.${detail}`,
          ),
        );
      }
    });

    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_STDIO_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "@dryrail/manifest", version: "0.3.0" },
      },
    });
  });
}
