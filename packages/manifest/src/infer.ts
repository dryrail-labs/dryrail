import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { ManifestError } from "./errors.js";
import { fetchMcpToolsList } from "./mcp-fetch.js";
import { convertOpenApiToMcpTools, isOpenApiDocument } from "./openapi-infer.js";
import { type BranchWireConfig, defineConfig, ManifestRegistry } from "./registry.js";
import {
  type BranchWireManifestV1,
  type BranchWireManifestV1Input,
  type McpToolDefinition,
  McpToolDefinitionSchema,
} from "./schema.js";
import { fetchMcpToolsListStdio } from "./stdio-fetch.js";
import { parseJsonOrYaml } from "./yaml-parse.js";

const READ_PREFIXES = [
  "get_",
  "list_",
  "search_",
  "fetch_",
  "describe_",
  "find_",
  "read_",
  "lookup_",
  "query_",
  "retrieve_",
  "check_",
  "verify_",
  "count_",
  "show_",
] as const;

const IRREVERSIBLE_WRITE_VERBS = [
  "send_",
  "charge_",
  "refund_",
  "transfer_",
  "payout_",
  "publish_",
  "post_",
  "emit_",
  "execute_",
  "run_",
  "drop_",
  "truncate_",
  "purge_",
  "delete_",
  "remove_",
  "cancel_",
  "void_",
  "revoke_",
  "grant_",
  "capture_",
  "confirm_",
  "finalize_",
  "submit_",
  "trigger_",
] as const;

const CREATE_VERBS = ["create_", "insert_", "add_", "register_", "open_", "reserve_"] as const;
const INVERSE_VERBS = [
  "delete_",
  "remove_",
  "cancel_",
  "release_",
  "close_",
  "archive_",
  "void_",
] as const;
const UPDATE_VERBS = ["update_", "patch_", "edit_", "modify_", "set_"] as const;
const DELETE_VERBS = [
  "delete_",
  "remove_",
  "cancel_",
  "release_",
  "close_",
  "archive_",
  "void_",
  "drop_",
  "purge_",
] as const;

export interface InferredToolSummary {
  readonly name: string;
  readonly effect: BranchWireManifestV1["effect"];
  readonly reviewStatus: "auto_safe" | "needs_human_review";
  readonly reason: string;
  readonly compensateWith?: string;
}

export interface InferManifestResult {
  readonly serverId: string;
  readonly config: BranchWireConfig;
  readonly toolCount: number;
  readonly autoSafeCount: number;
  readonly needsHumanReviewCount: number;
  readonly tools: readonly InferredToolSummary[];
}

export interface InferManifestOptions {
  readonly serverId?: string;
  readonly url?: string;
}

export type InferInputSource =
  | {
      readonly kind: "http";
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "from_file"; readonly path: string }
  | { readonly kind: "stdio"; readonly command: string }
  | { readonly kind: "openapi"; readonly path: string };

export interface InferTargetOptions {
  readonly source: InferInputSource;
  readonly serverId?: string;
  readonly timeoutMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeEntityType(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 64);
  return /^[a-z][a-z0-9_-]{0,63}$/.test(normalized) ? normalized : "resource";
}

function normalizeToolName(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

function stripVerbPrefix(toolName: string, prefixes: readonly string[]): string | undefined {
  const normalized = normalizeToolName(toolName);
  for (const prefix of prefixes) {
    if (normalized.startsWith(prefix)) {
      return normalized.slice(prefix.length);
    }
  }
  return undefined;
}

function singularizeNoun(noun: string): string {
  if (noun.endsWith("ies") && noun.length > 3) {
    return `${noun.slice(0, -3)}y`;
  }
  if (noun.endsWith("s") && !noun.endsWith("ss") && noun.length > 2) {
    return noun.slice(0, -1);
  }
  return noun;
}

function hasAnyPrefix(name: string, prefixes: readonly string[]): boolean {
  const normalized = normalizeToolName(name);
  return prefixes.some((p) => normalized.startsWith(p));
}

function getInputProperties(tool: McpToolDefinition): {
  readonly properties: Record<string, unknown>;
  readonly required: readonly string[];
  readonly allowAdditional: boolean;
} {
  const schema = tool.inputSchema;
  const properties = isPlainRecord(schema["properties"]) ? schema["properties"] : {};
  const required = Array.isArray(schema["required"])
    ? schema["required"].filter((k): k is string => typeof k === "string")
    : [];
  const allowAdditional = schema["additionalProperties"] === true;
  return { properties, required, allowAdditional };
}

function inferIdOutputLocation(tool: McpToolDefinition): {
  readonly idPointer: string;
  readonly templateExpr: string;
} | null {
  const out = tool.outputSchema;
  if (!isPlainRecord(out)) {
    return { idPointer: "/id", templateExpr: "{{ result.id }}" };
  }
  const props = isPlainRecord(out["properties"]) ? out["properties"] : undefined;
  const allowAdditional = out["additionalProperties"] === true;
  if (props === undefined || allowAdditional) {
    return { idPointer: "/id", templateExpr: "{{ result.id }}" };
  }
  if (Object.hasOwn(props, "id")) {
    return { idPointer: "/id", templateExpr: "{{ result.id }}" };
  }
  if (isPlainRecord(props["data"]) && isPlainRecord(props["data"]["properties"])) {
    if (Object.hasOwn(props["data"]["properties"], "id")) {
      return { idPointer: "/data/id", templateExpr: "{{ result.data.id }}" };
    }
  }
  const idKey = Object.keys(props).find((k) => k.endsWith("_id") || k === "key");
  if (idKey !== undefined) {
    return { idPointer: `/${idKey}`, templateExpr: `{{ result.${idKey} }}` };
  }
  return null;
}

function findIdArgKey(tool: McpToolDefinition, entityType: string): string | undefined {
  const { properties, required } = getInputProperties(tool);
  const candidates = ["id", `${entityType}_id`, `${singularizeNoun(entityType)}_id`, "target_id"];
  for (const c of candidates) {
    if (Object.hasOwn(properties, c)) return c;
  }
  if (
    required.length === 1 &&
    required[0] !== undefined &&
    Object.hasOwn(properties, required[0])
  ) {
    const prop = properties[required[0]];
    if (isPlainRecord(prop) && prop["type"] === "string") {
      return required[0];
    }
  }
  const anyId = Object.keys(properties).find((k) => k.endsWith("_id"));
  return anyId;
}

function buildCompensationArgs(
  forwardTool: McpToolDefinition,
  inverseTool: McpToolDefinition,
  entityType: string,
  resultIdExpr: string,
): Record<string, string> | null {
  const inv = getInputProperties(inverseTool);
  const fwd = getInputProperties(forwardTool);
  const args: Record<string, string> = {};

  const invIdKey = findIdArgKey(inverseTool, entityType);
  if (invIdKey !== undefined) {
    args[invIdKey] = resultIdExpr;
  }

  for (const reqKey of inv.required) {
    if (Object.hasOwn(args, reqKey)) continue;
    if (Object.hasOwn(fwd.properties, reqKey)) {
      args[reqKey] = `{{ args.${reqKey} }}`;
      continue;
    }
    return null;
  }

  if (Object.keys(args).length === 0) {
    if (inv.allowAdditional || Object.keys(inv.properties).length === 0) {
      args["id"] = resultIdExpr;
    } else {
      return null;
    }
  }

  return args;
}

function inferMonetarySpec(
  tool: McpToolDefinition,
): BranchWireManifestV1Input["monetary"] | undefined {
  const { properties } = getInputProperties(tool);
  const amountKey = ["amount", "amount_cents", "total_amount"].find((k) => {
    const prop = properties[k];
    if (!isPlainRecord(prop)) return false;
    const t = prop["type"];
    return t === "number" || t === "integer";
  });
  if (amountKey === undefined) return undefined;

  const currencyKey = ["currency", "currency_code"].find((k) => Object.hasOwn(properties, k));
  return {
    amountPointer: `/${amountKey}`,
    ...(currencyKey !== undefined ? { currencyPointer: `/${currencyKey}` } : {}),
    source: "args",
  };
}

function buildProjectionTemplate(tool: McpToolDefinition): Record<string, string> {
  const { properties } = getInputProperties(tool);
  const template: Record<string, string> = { id: "{{ $symbolicId }}" };
  let added = 0;
  for (const [key, schema] of Object.entries(properties)) {
    if (added >= 4) break;
    if (/secret|token|password|api_key/i.test(key)) continue;
    if (isPlainRecord(schema)) {
      const t = schema["type"];
      if (t === "string" || t === "number" || t === "integer" || t === "boolean") {
        template[key] = `{{ args.${key} }}`;
        added++;
      }
    }
  }
  return template;
}

function isConservativeRead(tool: McpToolDefinition): boolean {
  if (tool.annotations?.destructiveHint === true) {
    return false;
  }
  if (
    hasAnyPrefix(tool.name, IRREVERSIBLE_WRITE_VERBS) ||
    hasAnyPrefix(tool.name, CREATE_VERBS) ||
    hasAnyPrefix(tool.name, UPDATE_VERBS)
  ) {
    return false;
  }
  if (hasAnyPrefix(tool.name, READ_PREFIXES)) {
    return true;
  }
  return tool.annotations?.readOnlyHint === true;
}

/**
 * Runs deterministic heuristic inference over an MCP `tools/list` catalog and returns
 * a valid `BranchWireConfig` draft where every write requires explicit human review (`needs_human_review`).
 */
export function inferManifestFromTools(
  rawTools: readonly unknown[],
  options?: InferManifestOptions,
): InferManifestResult {
  const serverId = options?.serverId?.trim() || "default";
  const parsedTools: McpToolDefinition[] = [];

  for (const raw of rawTools) {
    const parsed = McpToolDefinitionSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        `Invalid MCP tool definition in catalog: ${parsed.error.issues[0]?.message ?? "schema error"}`,
      );
    }
    parsedTools.push(parsed.data);
  }

  const toolsByNormalizedName = new Map<string, McpToolDefinition>();
  for (const t of parsedTools) {
    const key = normalizeToolName(t.name);
    if (!toolsByNormalizedName.has(key)) {
      toolsByNormalizedName.set(key, t);
    }
  }
  const manifestMap: Record<string, BranchWireManifestV1Input> = {};
  const summaries: InferredToolSummary[] = [];

  for (const tool of parsedTools) {
    if (isConservativeRead(tool)) {
      manifestMap[tool.name] = {
        version: "v1",
        effect: "read",
        mergeable: false,
        reviewStatus: "auto_safe",
      };
      summaries.push({
        name: tool.name,
        effect: "read",
        reviewStatus: "auto_safe",
        reason:
          tool.annotations?.readOnlyHint === true
            ? "Explicit readOnlyHint: true without destructiveHint"
            : "Read-only naming convention (get/list/search/fetch/describe)",
      });
      continue;
    }

    const createdNoun = stripVerbPrefix(tool.name, CREATE_VERBS);
    if (createdNoun !== undefined && tool.annotations?.destructiveHint !== true) {
      const entityType = sanitizeEntityType(singularizeNoun(createdNoun));
      let pairedInverse: McpToolDefinition | undefined;
      for (const invVerb of INVERSE_VERBS) {
        const direct = toolsByNormalizedName.get(`${invVerb}${createdNoun}`);
        if (direct !== undefined && !isConservativeRead(direct)) {
          pairedInverse = direct;
          break;
        }
        const singular = toolsByNormalizedName.get(`${invVerb}${singularizeNoun(createdNoun)}`);
        if (singular !== undefined && !isConservativeRead(singular)) {
          pairedInverse = singular;
          break;
        }
      }

      if (pairedInverse !== undefined && pairedInverse.name !== tool.name) {
        const idLoc = inferIdOutputLocation(tool);
        if (idLoc !== null) {
          const compArgs = buildCompensationArgs(
            tool,
            pairedInverse,
            entityType,
            idLoc.templateExpr,
          );
          if (compArgs !== null) {
            const monetary = inferMonetarySpec(tool);
            manifestMap[tool.name] = {
              version: "v1",
              effect: "write_compensatable",
              operation: "insert",
              entityType,
              idPointer: idLoc.idPointer,
              projection: { template: buildProjectionTemplate(tool) },
              compensateWith: {
                tool: pairedInverse.name,
                args: compArgs,
              },
              mergeable: false,
              ...(monetary !== undefined ? { monetary } : {}),
              reviewStatus: "needs_human_review",
            };
            summaries.push({
              name: tool.name,
              effect: "write_compensatable",
              reviewStatus: "needs_human_review",
              compensateWith: pairedInverse.name,
              reason: `Paired create/inverse candidate with "${pairedInverse.name}" (requires human review before production)`,
            });
            continue;
          }
        }
      }
    }

    const monetary = inferMonetarySpec(tool);
    const deleteNoun = stripVerbPrefix(tool.name, DELETE_VERBS);
    const updateNoun = stripVerbPrefix(tool.name, UPDATE_VERBS);

    if (deleteNoun !== undefined) {
      const entityType = sanitizeEntityType(singularizeNoun(deleteNoun));
      const targetArg = findIdArgKey(tool, entityType);
      manifestMap[tool.name] = {
        version: "v1",
        effect: "write_irreversible",
        operation: targetArg !== undefined ? "delete" : "action",
        ...(targetArg !== undefined ? { entityType, targetArgPointer: `/${targetArg}` } : {}),
        mergeable: false,
        ...(monetary !== undefined ? { monetary } : {}),
        reviewStatus: "needs_human_review",
      };
    } else if (updateNoun !== undefined) {
      const entityType = sanitizeEntityType(singularizeNoun(updateNoun));
      const targetArg = findIdArgKey(tool, entityType);
      manifestMap[tool.name] = {
        version: "v1",
        effect: "write_irreversible",
        operation: targetArg !== undefined ? "update" : "action",
        ...(targetArg !== undefined ? { entityType, targetArgPointer: `/${targetArg}` } : {}),
        mergeable: false,
        ...(monetary !== undefined ? { monetary } : {}),
        reviewStatus: "needs_human_review",
      };
    } else {
      manifestMap[tool.name] = {
        version: "v1",
        effect: "write_irreversible",
        operation: "action",
        mergeable: false,
        ...(monetary !== undefined ? { monetary } : {}),
        reviewStatus: "needs_human_review",
      };
    }

    summaries.push({
      name: tool.name,
      effect: "write_irreversible",
      reviewStatus: "needs_human_review",
      reason: "Conservative fail-safe classification for mutating or ambiguous tool",
    });
  }

  const config = defineConfig({
    version: "v1",
    defaultMode: "shadow",
    servers: {
      [serverId]: {
        ...(options?.url !== undefined ? { url: options.url } : {}),
        tools: manifestMap,
      },
    },
  });

  // Verify the generated config passes full cross-reference validation against the source tools.
  const registry = new ManifestRegistry(config);
  registry.overlayServerTools(serverId, parsedTools);

  const autoSafeCount = summaries.filter((s) => s.reviewStatus === "auto_safe").length;
  const needsHumanReviewCount = summaries.filter(
    (s) => s.reviewStatus === "needs_human_review",
  ).length;

  return {
    serverId,
    config,
    toolCount: summaries.length,
    autoSafeCount,
    needsHumanReviewCount,
    tools: summaries,
  };
}

function extractToolsFromDocument(doc: unknown): readonly unknown[] {
  if (Array.isArray(doc)) {
    return doc;
  }
  if (isPlainRecord(doc)) {
    if (isPlainRecord(doc["result"]) && Array.isArray(doc["result"]["tools"])) {
      return doc["result"]["tools"];
    }
    if (Array.isArray(doc["tools"])) {
      return doc["tools"];
    }
  }
  throw new ManifestError(
    "BW_MANIFEST_INVALID",
    "Expected an MCP tools/list JSON array, { tools: [...] }, or { result: { tools: [...] } }.",
  );
}

/**
 * Loads tools from any of the 4 supported `infer` sources (HTTP MCP, exported tools/list file,
 * stdio MCP server, or OpenAPI YAML/JSON spec) and returns the inferred `BranchWireConfig` draft.
 */
export async function inferManifestTarget(
  options: InferTargetOptions,
): Promise<InferManifestResult> {
  const { source } = options;
  let tools: readonly unknown[];
  let inferredServerId = options.serverId;
  let serverUrl: string | undefined;

  if (source.kind === "http") {
    tools = await fetchMcpToolsList(source.url, {
      ...(source.headers !== undefined ? { headers: source.headers } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    inferredServerId ??= new URL(source.url).host.replace(/[^a-zA-Z0-9_-]/g, "_");
    serverUrl = source.url;
  } else if (source.kind === "from_file") {
    const rawText = readFileSync(source.path, "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    tools = extractToolsFromDocument(parsed);
    inferredServerId ??=
      basename(source.path)
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_") || "default";
  } else if (source.kind === "stdio") {
    tools = await fetchMcpToolsListStdio(source.command, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    inferredServerId ??= "stdio";
  } else {
    const rawText = readFileSync(source.path, "utf8");
    const parsed = parseJsonOrYaml(rawText);
    if (isOpenApiDocument(parsed)) {
      tools = convertOpenApiToMcpTools(parsed);
    } else {
      tools = extractToolsFromDocument(parsed);
    }
    inferredServerId ??=
      basename(source.path)
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_") || "openapi";
  }

  return inferManifestFromTools(tools, {
    serverId: inferredServerId,
    ...(serverUrl !== undefined ? { url: serverUrl } : {}),
  });
}

/**
 * Formats a concise human-readable summary of an `InferManifestResult`.
 */
export function formatInferSummary(result: InferManifestResult): string {
  const lines = [
    `DryRail Manifest Infer (${result.serverId}): ${String(result.toolCount)} tools`,
    `Review status: ${String(result.autoSafeCount)} auto_safe, ${String(result.needsHumanReviewCount)} needs_human_review`,
  ];
  for (const tool of result.tools) {
    const comp =
      tool.compensateWith !== undefined ? ` -> compensateWith:${tool.compensateWith}` : "";
    lines.push(`  - ${tool.name}: ${tool.effect} [${tool.reviewStatus}]${comp}`);
  }
  return lines.join("\n");
}
