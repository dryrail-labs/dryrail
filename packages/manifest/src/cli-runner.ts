import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { formatConformanceReport, validateManifestTarget } from "./conformance.js";
import { formatInferSummary, type InferInputSource, inferManifestTarget } from "./infer.js";
import { exportManifestJsonSchema } from "./schema.js";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const CLI_HELP = [
  "Usage:",
  "  dryrail-manifest validate <path-or-mcp-url> [--strict] [--json] [--server <id>] [--header <Name: Value>] [--timeout-ms <ms>]",
  "  dryrail-manifest infer [<mcp-url-or-openapi-path>] [--from-file <tools.json>] [--stdio <cmd>] [--out <file>] [--server <id>] [--header <Name: Value>] [--timeout-ms <ms>] [--strict] [--json]",
  "  dryrail-manifest schema",
  "  dryrail-manifest --help",
].join("\n");

function parseHeaderFlags(rawHeaders: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of rawHeaders) {
    const colonIdx = entry.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error('Invalid --header format: expected "Name: Value".');
    }
    const name = entry.slice(0, colonIdx).trim();
    const value = entry.slice(colonIdx + 1).trim();
    if (name.length === 0) {
      throw new Error("Invalid --header format: empty header name.");
    }
    out[name] = value;
  }
  return out;
}

function parseTimeoutFlag(rawTimeout: string | undefined): number {
  if (rawTimeout === undefined) {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsedTimeout = Number(rawTimeout);
  if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
    throw new Error(`Invalid --timeout-ms "${rawTimeout}".`);
  }
  return parsedTimeout;
}

function resolveInferSource(
  target: string | undefined,
  fromFile: string | undefined,
  stdioCommand: string | undefined,
  headers: Readonly<Record<string, string>>,
): InferInputSource {
  const modeCount =
    (target !== undefined ? 1 : 0) +
    (fromFile !== undefined ? 1 : 0) +
    (stdioCommand !== undefined ? 1 : 0);

  if (modeCount === 0) {
    throw new Error(
      "Missing infer input: provide <url-or-openapi-path>, --from-file <path>, or --stdio <command>.",
    );
  }
  if (modeCount > 1) {
    throw new Error(
      "Ambiguous infer input: specify only one of positional target, --from-file, or --stdio.",
    );
  }

  if (fromFile !== undefined) {
    return { kind: "from_file", path: fromFile };
  }
  if (stdioCommand !== undefined) {
    return { kind: "stdio", command: stdioCommand };
  }
  if (target !== undefined && /^https?:\/\//i.test(target)) {
    return { kind: "http", url: target, headers };
  }
  return { kind: "openapi", path: target ?? "" };
}

/**
 * Executes the `@branchwire/manifest` conformance and inference CLI and returns a process exit code.
 */
export async function runManifestCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (line) => console.log(line),
    stderr: (line) => console.error(line),
  },
): Promise<number> {
  let parsedArgs: ReturnType<typeof parseArgs>;
  try {
    parsedArgs = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        json: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        server: { type: "string" },
        header: { type: "string", multiple: true, default: [] },
        "timeout-ms": { type: "string" },
        "from-file": { type: "string" },
        stdio: { type: "string" },
        out: { type: "string" },
      },
    });
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    io.stderr(CLI_HELP);
    return 2;
  }

  const values = parsedArgs.values as {
    help?: boolean;
    json?: boolean;
    strict?: boolean;
    server?: string;
    header?: string[];
    "timeout-ms"?: string;
    "from-file"?: string;
    stdio?: string;
    out?: string;
  };
  const positionals = parsedArgs.positionals;

  if (values.help === true || positionals.length === 0) {
    io.stdout(CLI_HELP);
    return positionals.length === 0 && values.help !== true ? 2 : 0;
  }

  const command = positionals[0];
  if (command === "schema") {
    io.stdout(JSON.stringify(exportManifestJsonSchema(), null, 2));
    return 0;
  }

  if (command === "validate") {
    const target = positionals[1];
    if (target === undefined || target.trim().length === 0) {
      io.stderr("Missing target path or MCP server URL for validate command.");
      io.stderr(CLI_HELP);
      return 2;
    }

    let headers: Record<string, string>;
    let timeoutMs: number;
    try {
      headers = parseHeaderFlags(values.header ?? []);
      timeoutMs = parseTimeoutFlag(values["timeout-ms"]);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 2;
    }

    try {
      const report = await validateManifestTarget(target, {
        strict: values.strict ?? false,
        ...(values.server !== undefined ? { serverId: values.server } : {}),
        headers,
        timeoutMs,
      });
      io.stdout(formatConformanceReport(report, values.json ?? false));
      return report.ok ? 0 : 1;
    } catch (err) {
      io.stderr(`Validation target error: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }

  if (command === "infer") {
    let headers: Record<string, string>;
    let timeoutMs: number;
    let source: InferInputSource;
    try {
      headers = parseHeaderFlags(values.header ?? []);
      timeoutMs = parseTimeoutFlag(values["timeout-ms"]);
      source = resolveInferSource(positionals[1], values["from-file"], values.stdio, headers);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      io.stderr(CLI_HELP);
      return 2;
    }

    try {
      const result = await inferManifestTarget({
        source,
        ...(values.server !== undefined ? { serverId: values.server } : {}),
        timeoutMs,
      });

      const formattedConfig = JSON.stringify(result.config, null, 2);
      if (values.out !== undefined) {
        writeFileSync(values.out, `${formattedConfig}\n`, "utf8");
        io.stdout(
          values.json
            ? JSON.stringify({ ...result, outPath: values.out }, null, 2)
            : `${formatInferSummary(result)}\nWrote draft manifest to ${values.out}`,
        );
      } else {
        io.stdout(formattedConfig);
      }

      if (values.strict === true && result.needsHumanReviewCount > 0) {
        io.stderr(
          `Strict gate failed: ${String(result.needsHumanReviewCount)} tool(s) are marked "needs_human_review" and require human confirmation.`,
        );
        return 1;
      }
      return 0;
    } catch (err) {
      io.stderr(`Infer target error: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }

  io.stderr(`Unknown command "${String(command)}".`);
  io.stderr(CLI_HELP);
  return 2;
}
