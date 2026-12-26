import { ManifestError } from "./errors.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const MCP_PROTOCOL_VERSION = "2026-07-28";
const MAX_PAGINATION_PAGES = 20;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseMcpJsonRpcPayload(rawBody: string, contentType: string): unknown {
  const trimmed = rawBody.trim();
  if (
    !contentType.includes("text/event-stream") &&
    (trimmed.startsWith("{") || trimmed.startsWith("["))
  ) {
    return JSON.parse(trimmed) as unknown;
  }

  const blocks = trimmed.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (payload.length === 0 || payload === "[DONE]") continue;
    try {
      return JSON.parse(payload) as unknown;
    } catch {
      // Keep scanning frames for a valid JSON-RPC payload.
    }
  }

  throw new ManifestError(
    "BW_MANIFEST_INVALID",
    "Unable to extract a JSON-RPC payload from the MCP server response.",
  );
}

async function postJsonRpc(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ readonly res: Response; readonly rawBody: string }> {
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawBody = await res.text();
  return { res, rawBody };
}

function extractSessionHeader(headers: Headers): string | undefined {
  const sessionId = headers.get("mcp-session-id")?.trim();
  return sessionId !== undefined && sessionId.length > 0 ? sessionId : undefined;
}

/**
 * Fetches `tools/list` from a Streamable HTTP MCP server (`2026-07-28`), supporting both
 * stateless endpoints and stateful session endpoints (`initialize` -> `Mcp-Session-Id` -> `tools/list`)
 * as well as `nextCursor` pagination.
 */
export async function fetchMcpToolsList(
  urlString: string,
  options?: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly timeoutMs?: number;
    readonly fetchFn?: typeof fetch;
  },
): Promise<readonly unknown[]> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(urlString);
  } catch (err) {
    throw new ManifestError("BW_MANIFEST_INVALID", `Invalid MCP server URL: ${urlString}`, [], {
      cause: err,
    });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new ManifestError(
      "BW_MANIFEST_INVALID",
      `Unsupported MCP URL protocol "${parsedUrl.protocol}". Expected http: or https:.`,
    );
  }

  const fetchImpl = options?.fetchFn ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = parsedUrl.toString();

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    ...options?.headers,
  };

  let sessionId: string | undefined;
  let nextReqId = 1;

  const fetchToolsPage = async (
    cursor?: string,
  ): Promise<{ readonly tools: readonly unknown[]; readonly nextCursor?: string }> => {
    const reqHeaders = {
      ...baseHeaders,
      ...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
    };
    const params = cursor !== undefined ? { cursor } : {};
    const { res, rawBody } = await postJsonRpc(
      fetchImpl,
      url,
      reqHeaders,
      {
        jsonrpc: "2.0",
        id: nextReqId++,
        method: "tools/list",
        params,
      },
      timeoutMs,
    );

    if (!res.ok) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        `MCP endpoint returned HTTP ${String(res.status)} for tools/list.`,
      );
    }

    const contentType = res.headers.get("content-type") ?? "";
    const rpc = parseMcpJsonRpcPayload(rawBody, contentType);
    if (!isPlainRecord(rpc)) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        "MCP tools/list response is not a JSON object.",
      );
    }
    if (isPlainRecord(rpc["error"])) {
      const msg =
        typeof rpc["error"]["message"] === "string"
          ? rpc["error"]["message"]
          : "MCP server returned JSON-RPC error.";
      throw new ManifestError("BW_MANIFEST_INVALID", `MCP tools/list error: ${msg}`);
    }
    if (!isPlainRecord(rpc["result"]) || !Array.isArray(rpc["result"]["tools"])) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        "MCP tools/list response is missing result.tools array.",
      );
    }
    const next =
      typeof rpc["result"]["nextCursor"] === "string" && rpc["result"]["nextCursor"].length > 0
        ? rpc["result"]["nextCursor"]
        : undefined;
    return { tools: rpc["result"]["tools"], ...(next !== undefined ? { nextCursor: next } : {}) };
  };

  // Try direct tools/list first (fast path for stateless Streamable HTTP endpoints);
  // if the server requires initialization or returns an HTTP 400/404 session error, perform
  // a full MCP initialize -> notifications/initialized -> tools/list handshake.
  let firstPage: { readonly tools: readonly unknown[]; readonly nextCursor?: string };
  try {
    firstPage = await fetchToolsPage();
  } catch {
    const initRes = await postJsonRpc(
      fetchImpl,
      url,
      baseHeaders,
      {
        jsonrpc: "2.0",
        id: nextReqId++,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "@dryrail/manifest", version: "0.3.0" },
        },
      },
      timeoutMs,
    );
    if (!initRes.res.ok) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        `MCP endpoint returned HTTP ${String(initRes.res.status)} for initialize/tools/list.`,
      );
    }
    sessionId = extractSessionHeader(initRes.res.headers);
    const notifHeaders = {
      ...baseHeaders,
      ...(sessionId !== undefined ? { "mcp-session-id": sessionId } : {}),
    };
    await postJsonRpc(
      fetchImpl,
      url,
      notifHeaders,
      {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      },
      timeoutMs,
    ).catch(() => undefined);
    firstPage = await fetchToolsPage();
  }

  const allTools: unknown[] = [...firstPage.tools];
  let cursor = firstPage.nextCursor;
  for (let page = 1; cursor !== undefined && page < MAX_PAGINATION_PAGES; page++) {
    const nextPage = await fetchToolsPage(cursor);
    allTools.push(...nextPage.tools);
    cursor = nextPage.nextCursor;
  }

  return allTools;
}
