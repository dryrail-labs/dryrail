import { readFileSync } from "node:fs";
import { ManifestError, type ManifestIssue } from "./errors.js";
import { fetchMcpToolsList } from "./mcp-fetch.js";
import {
  type BranchWireConfig,
  BranchWireConfigSchema,
  ManifestRegistry,
  type ResolvedToolClassification,
} from "./registry.js";
import { type BranchWireManifestV1, McpToolDefinitionSchema, parseManifest } from "./schema.js";

export type ConformanceTargetType =
  | "branchwire_config"
  | "mcp_tools_list"
  | "mcp_tool"
  | "manifest_map"
  | "single_manifest";

export interface ConformanceToolSummary {
  readonly serverId: string;
  readonly name: string;
  readonly effectiveEffect: ResolvedToolClassification["effectiveEffect"];
  readonly blockedInShadow: boolean;
  readonly source: ResolvedToolClassification["source"];
}

export interface ConformanceReport {
  readonly ok: boolean;
  readonly targetType: ConformanceTargetType;
  readonly toolCount: number;
  readonly explicitCount: number;
  readonly inferredReadonlyCount: number;
  readonly blockedInShadowCount: number;
  readonly issues: readonly ManifestIssue[];
  readonly warnings: readonly string[];
  readonly tools: readonly ConformanceToolSummary[];
}

export interface ValidateDocumentOptions {
  readonly strict?: boolean;
  readonly serverId?: string;
}

export interface ValidateTargetOptions extends ValidateDocumentOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pushManifestErrorIssues(
  issues: ManifestIssue[],
  err: unknown,
  fallbackPath: string,
): void {
  if (err instanceof ManifestError) {
    if (err.issues.length > 0) {
      issues.push(...err.issues);
    } else {
      issues.push({ path: fallbackPath, message: err.message });
    }
    return;
  }
  issues.push({
    path: fallbackPath,
    message: err instanceof Error ? err.message : String(err),
  });
}

function summarizeClassifications(
  serverId: string,
  entries: readonly ResolvedToolClassification[],
  strict: boolean,
  issues: ManifestIssue[],
  warnings: string[],
  tools: ConformanceToolSummary[],
): { explicit: number; inferredReadonly: number; blocked: number } {
  let explicit = 0;
  let inferredReadonly = 0;
  let blocked = 0;

  for (const entry of entries) {
    tools.push({
      serverId,
      name: entry.tool.name,
      effectiveEffect: entry.effectiveEffect,
      blockedInShadow: entry.blockedInShadow,
      source: entry.source,
    });
    if (entry.source === "explicit_config" || entry.source === "explicit_upstream") {
      explicit++;
      if (entry.manifest.reviewStatus === "needs_human_review") {
        const msg = `Tool "${entry.tool.name}" on "${serverId}" is marked reviewStatus: "needs_human_review" and requires explicit human approval.`;
        if (strict) {
          issues.push({ path: `/${serverId}/${entry.tool.name}/reviewStatus`, message: msg });
        } else {
          warnings.push(msg);
        }
      }
    } else if (entry.source === "inferred_readonly") {
      inferredReadonly++;
    } else {
      blocked++;
      const msg = `Tool "${entry.tool.name}" on "${serverId}" has no x-dryrail manifest and will fail-closed in shadow mode (BW_TOOL_BLOCKED_SHADOW).`;
      if (strict) {
        issues.push({ path: `/${serverId}/${entry.tool.name}`, message: msg });
      } else {
        warnings.push(msg);
      }
    }
  }

  return { explicit, inferredReadonly, blocked };
}

function detectManifestCompensationCycles(
  serverId: string,
  entries: ReadonlyMap<string, BranchWireManifestV1>,
  issues: ManifestIssue[],
): void {
  const state = new Map<string, number>();
  const stack: string[] = [];

  const visit = (toolName: string): void => {
    state.set(toolName, 1);
    stack.push(toolName);

    const targetName = entries.get(toolName)?.compensateWith?.tool;
    if (targetName !== undefined && targetName !== toolName && entries.has(targetName)) {
      const targetState = state.get(targetName) ?? 0;
      if (targetState === 1) {
        const cycleStart = stack.indexOf(targetName);
        const cyclePath = [...stack.slice(cycleStart), targetName];
        issues.push({
          path: `/${serverId}/${toolName}/compensateWith/tool`,
          message: `Compensation cycle detected: ${cyclePath.join(" -> ")}.`,
        });
      } else if (targetState === 0) {
        visit(targetName);
      }
    }

    stack.pop();
    state.set(toolName, 2);
  };

  for (const toolName of entries.keys()) {
    if ((state.get(toolName) ?? 0) === 0) {
      visit(toolName);
    }
  }
}

function validateManifestMap(
  map: Readonly<Record<string, unknown>>,
  serverId: string,
  strict: boolean,
): ConformanceReport {
  const issues: ManifestIssue[] = [];
  const warnings: string[] = [];
  const tools: ConformanceToolSummary[] = [];
  const parsedMap = new Map<string, BranchWireManifestV1>();

  for (const [toolName, rawManifest] of Object.entries(map)) {
    try {
      const parsed = parseManifest(rawManifest);
      parsedMap.set(toolName, parsed);
      if (parsed.reviewStatus === "needs_human_review") {
        const msg = `Tool "${toolName}" on "${serverId}" is marked reviewStatus: "needs_human_review" and requires explicit human approval.`;
        if (strict) {
          issues.push({ path: `/${serverId}/${toolName}/reviewStatus`, message: msg });
        } else {
          warnings.push(msg);
        }
      }
      tools.push({
        serverId,
        name: toolName,
        effectiveEffect: parsed.effect,
        blockedInShadow: false,
        source: "explicit_config",
      });
    } catch (err) {
      if (err instanceof ManifestError && err.issues.length > 0) {
        for (const issue of err.issues) {
          issues.push({
            path: `/${serverId}/${toolName}${issue.path === "/" ? "" : issue.path}`,
            message: issue.message,
          });
        }
      } else {
        pushManifestErrorIssues(issues, err, `/${serverId}/${toolName}`);
      }
    }
  }

  // Synthesize minimal tool definitions to run full server-level cross-reference and cycle checks.
  if (issues.length === 0 && parsedMap.size > 0) {
    const syntheticTools = [...parsedMap.entries()].map(([name, manifest]) => ({
      name,
      inputSchema: { type: "object", additionalProperties: true },
      "x-dryrail": manifest,
    }));
    const registry = new ManifestRegistry();
    try {
      registry.overlayServerTools(serverId, syntheticTools);
    } catch (err) {
      pushManifestErrorIssues(issues, err, `/${serverId}`);
    }
    detectManifestCompensationCycles(serverId, parsedMap, issues);
  }

  if (strict && parsedMap.size === 0 && issues.length === 0) {
    issues.push({ path: `/${serverId}`, message: "Manifest map contains zero tools." });
  }

  return {
    ok: issues.length === 0,
    targetType: "manifest_map",
    toolCount: tools.length,
    explicitCount: tools.length,
    inferredReadonlyCount: 0,
    blockedInShadowCount: 0,
    issues,
    warnings,
    tools,
  };
}

function validateToolsArray(
  rawTools: readonly unknown[],
  targetType: ConformanceTargetType,
  serverId: string,
  strict: boolean,
): ConformanceReport {
  const issues: ManifestIssue[] = [];
  const warnings: string[] = [];
  const tools: ConformanceToolSummary[] = [];

  const validTools: unknown[] = [];
  for (let i = 0; i < rawTools.length; i++) {
    const raw = rawTools[i];
    const parsed = McpToolDefinitionSchema.safeParse(raw);
    if (!parsed.success) {
      const toolLabel =
        isPlainRecord(raw) && typeof raw["name"] === "string" ? raw["name"] : `index_${i}`;
      for (const issue of parsed.error.issues) {
        const sub = issue.path.length > 0 ? `/${issue.path.join("/")}` : "";
        issues.push({
          path: `/${serverId}/${toolLabel}${sub}`,
          message: issue.message,
        });
      }
    } else {
      validTools.push(parsed.data);
    }
  }

  let explicitCount = 0;
  let inferredReadonlyCount = 0;
  let blockedInShadowCount = 0;

  if (issues.length === 0) {
    const registry = new ManifestRegistry();
    try {
      const entries = registry.overlayServerTools(serverId, validTools);
      const counts = summarizeClassifications(serverId, entries, strict, issues, warnings, tools);
      explicitCount = counts.explicit;
      inferredReadonlyCount = counts.inferredReadonly;
      blockedInShadowCount = counts.blocked;
    } catch (err) {
      pushManifestErrorIssues(issues, err, "/");
    }
    const manifestEntries = new Map<string, BranchWireManifestV1>();
    for (const tool of validTools) {
      const parsedTool = McpToolDefinitionSchema.safeParse(tool);
      if (parsedTool.success) {
        const resolvedManifest = parsedTool.data["x-dryrail"] ?? parsedTool.data["x-branchwire"];
        if (resolvedManifest !== undefined) {
          manifestEntries.set(parsedTool.data.name, resolvedManifest);
        }
      }
    }
    detectManifestCompensationCycles(serverId, manifestEntries, issues);
  }

  return {
    ok: issues.length === 0,
    targetType,
    toolCount: tools.length,
    explicitCount,
    inferredReadonlyCount,
    blockedInShadowCount,
    issues,
    warnings,
    tools,
  };
}

function validateBranchWireConfig(input: unknown, strict: boolean): ConformanceReport {
  const parsed = BranchWireConfigSchema.safeParse(input);
  if (!parsed.success) {
    const issues: ManifestIssue[] = parsed.error.issues.map((i) => ({
      path: i.path.length > 0 ? `/${i.path.join("/")}` : "/",
      message: i.message,
    }));
    return {
      ok: false,
      targetType: "branchwire_config",
      toolCount: 0,
      explicitCount: 0,
      inferredReadonlyCount: 0,
      blockedInShadowCount: 0,
      issues,
      warnings: [],
      tools: [],
    };
  }

  const cfg: BranchWireConfig = parsed.data;
  const issues: ManifestIssue[] = [];
  const warnings: string[] = [];
  const tools: ConformanceToolSummary[] = [];

  for (const [serverId, serverCfg] of Object.entries(cfg.servers)) {
    const sub = validateManifestMap(serverCfg.tools, serverId, strict);
    issues.push(...sub.issues);
    warnings.push(...sub.warnings);
    tools.push(...sub.tools);
  }

  return {
    ok: issues.length === 0,
    targetType: "branchwire_config",
    toolCount: tools.length,
    explicitCount: tools.length,
    inferredReadonlyCount: 0,
    blockedInShadowCount: 0,
    issues,
    warnings,
    tools,
  };
}

/**
 * Validates any supported `x-branchwire` document shape:
 * - MCP `tools/list` envelope (`{ result: { tools } }`, `{ tools }`, or `McpToolDefinition[]`)
 * - Single `McpToolDefinition`
 * - `BranchWireConfig` (`{ version: "v1", servers: { ... } }`)
 * - Single `BranchWireManifestV1` (`{ effect: ... }`) or `Record<string, BranchWireManifestV1>`
 */
export function validateManifestDocument(
  input: unknown,
  options?: ValidateDocumentOptions,
): ConformanceReport {
  const strict = options?.strict ?? false;
  const serverId = options?.serverId ?? "default";

  if (Array.isArray(input)) {
    return validateToolsArray(input, "mcp_tools_list", serverId, strict);
  }

  if (!isPlainRecord(input)) {
    return {
      ok: false,
      targetType: "single_manifest",
      toolCount: 0,
      explicitCount: 0,
      inferredReadonlyCount: 0,
      blockedInShadowCount: 0,
      issues: [{ path: "/", message: "Input must be a JSON object or array of MCP tools." }],
      warnings: [],
      tools: [],
    };
  }

  if (isPlainRecord(input["result"]) && Array.isArray(input["result"]["tools"])) {
    return validateToolsArray(input["result"]["tools"], "mcp_tools_list", serverId, strict);
  }

  if (Array.isArray(input["tools"])) {
    return validateToolsArray(input["tools"], "mcp_tools_list", serverId, strict);
  }

  if (isPlainRecord(input["servers"])) {
    return validateBranchWireConfig(input, strict);
  }

  if (typeof input["name"] === "string" && isPlainRecord(input["inputSchema"])) {
    return validateToolsArray([input], "mcp_tool", serverId, strict);
  }

  if (typeof input["effect"] === "string") {
    try {
      const manifest = parseManifest(input);
      const issues: ManifestIssue[] = [];
      const warnings: string[] = [];
      if (manifest.reviewStatus === "needs_human_review") {
        const msg =
          'Manifest is marked reviewStatus: "needs_human_review" and requires explicit human approval.';
        if (strict) {
          issues.push({ path: "/reviewStatus", message: msg });
        } else {
          warnings.push(msg);
        }
      }
      return {
        ok: issues.length === 0,
        targetType: "single_manifest",
        toolCount: 1,
        explicitCount: 1,
        inferredReadonlyCount: 0,
        blockedInShadowCount: 0,
        issues,
        warnings,
        tools: [
          {
            serverId,
            name: "(single)",
            effectiveEffect: manifest.effect,
            blockedInShadow: false,
            source: "explicit_config",
          },
        ],
      };
    } catch (err) {
      const issues: ManifestIssue[] = [];
      pushManifestErrorIssues(issues, err, "/");
      return {
        ok: false,
        targetType: "single_manifest",
        toolCount: 0,
        explicitCount: 0,
        inferredReadonlyCount: 0,
        blockedInShadowCount: 0,
        issues,
        warnings: [],
        tools: [],
      };
    }
  }

  return validateManifestMap(input, serverId, strict);
}

/**
 * Validates either a local JSON file path or a live MCP endpoint URL (`http://` / `https://`).
 */
export async function validateManifestTarget(
  target: string,
  options?: ValidateTargetOptions,
): Promise<ConformanceReport> {
  if (/^https?:\/\//i.test(target)) {
    const tools = await fetchMcpToolsList(target, {
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    const hostLabel = new URL(target).host.replace(/[^a-zA-Z0-9_-]/g, "_");
    return validateManifestDocument(
      { tools },
      {
        strict: options?.strict ?? false,
        serverId: options?.serverId ?? hostLabel,
      },
    );
  }

  const rawText = readFileSync(target, "utf8");
  const parsedJson = JSON.parse(rawText) as unknown;
  return validateManifestDocument(parsedJson, options);
}

/**
 * Formats a `ConformanceReport` as either machine-readable JSON or concise ASCII text.
 */
export function formatConformanceReport(report: ConformanceReport, asJson: boolean): string {
  if (asJson) {
    return JSON.stringify(report, null, 2);
  }

  const lines: string[] = [
    `BranchWire Manifest Conformance (${report.targetType}): ${report.ok ? "PASS" : "FAIL"}`,
    `Tools: ${String(report.toolCount)} total (${String(report.explicitCount)} explicit, ${String(report.inferredReadonlyCount)} inferred_readonly, ${String(report.blockedInShadowCount)} fail_closed_default)`,
  ];

  if (report.warnings.length > 0) {
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  if (report.issues.length > 0) {
    lines.push("Errors:");
    for (const issue of report.issues) {
      lines.push(`  - ${issue.path}: ${issue.message}`);
    }
  }

  return lines.join("\n");
}
