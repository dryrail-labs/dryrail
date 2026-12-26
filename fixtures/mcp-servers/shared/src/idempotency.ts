import type { DatabaseSync } from "node:sqlite";
import { hashArgs } from "./sqlite-helper.js";

export const IDEMPOTENCY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS idempotency_records (
  idempotency_key TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export interface ToolResultPayload {
  readonly isError?: boolean;
  readonly structuredContent: Record<string, unknown>;
}

/**
 * Executes `work` at most once per `(idempotencyKey, tool, args)` tuple,
 * returning the cached response on retries and failing on key reuse with different params.
 */
export function runIdempotent(
  db: DatabaseSync,
  idempotencyKey: string | undefined,
  tool: string,
  args: unknown,
  work: () => ToolResultPayload,
): ToolResultPayload {
  if (idempotencyKey === undefined || idempotencyKey.trim().length === 0) {
    return work();
  }

  const argsHash = hashArgs(args);
  const existing = db
    .prepare(
      "SELECT tool, args_hash, response_json FROM idempotency_records WHERE idempotency_key = ?",
    )
    .get(idempotencyKey) as { tool: string; args_hash: string; response_json: string } | undefined;

  if (existing !== undefined) {
    if (existing.tool !== tool || existing.args_hash !== argsHash) {
      return {
        isError: true,
        structuredContent: {
          error: {
            code: "idempotency_key_conflict",
            message: `Idempotency-Key "${idempotencyKey}" was already used with different tool/arguments.`,
          },
        },
      };
    }
    return JSON.parse(existing.response_json) as ToolResultPayload;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const inside = db
      .prepare(
        "SELECT tool, args_hash, response_json FROM idempotency_records WHERE idempotency_key = ?",
      )
      .get(idempotencyKey) as
      | { tool: string; args_hash: string; response_json: string }
      | undefined;
    if (inside !== undefined) {
      db.exec("COMMIT");
      return JSON.parse(inside.response_json) as ToolResultPayload;
    }

    const result = work();
    if (!result.isError) {
      db.prepare(
        "INSERT INTO idempotency_records (idempotency_key, tool, args_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(idempotencyKey, tool, argsHash, JSON.stringify(result), Date.now());
    }
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback failure
    }
    throw err;
  }
}

export function extractIdempotencyKey(
  headers: Headers | undefined,
  argValue: unknown,
): string | undefined {
  const headerKey = headers?.get("idempotency-key")?.trim();
  if (headerKey !== undefined && headerKey.length > 0) {
    return headerKey;
  }
  if (typeof argValue === "string" && argValue.trim().length > 0) {
    return argValue.trim();
  }
  return undefined;
}
