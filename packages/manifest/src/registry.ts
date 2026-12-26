import { z } from "zod";
import { ManifestError, type ManifestIssue } from "./errors.js";
import { parseJsonPointer } from "./json-pointer.js";
import {
  type BranchWireManifestV1,
  BranchWireManifestV1Schema,
  type McpToolAnnotations,
  type McpToolDefinition,
  McpToolDefinitionSchema,
  type ToolEffect,
} from "./schema.js";
import { extractTemplateExpressions } from "./template.js";

export const ServerManifestConfigSchema = z.strictObject({
  url: z.string().url().optional(),
  tools: z.record(z.string().min(1), BranchWireManifestV1Schema).default({}),
});

export const BranchWireConfigSchema = z.strictObject({
  version: z.literal("v1").default("v1"),
  defaultMode: z.enum(["shadow", "passthrough"]).default("shadow"),
  servers: z.record(z.string().min(1), ServerManifestConfigSchema).default({}),
});

export type ServerManifestConfig = z.infer<typeof ServerManifestConfigSchema>;
export type BranchWireConfig = z.infer<typeof BranchWireConfigSchema>;
export type BranchWireConfigInput = z.input<typeof BranchWireConfigSchema>;

/**
 * Typed helper for `branchwire.config.ts` configuration files.
 */
export function defineConfig(config: BranchWireConfigInput): BranchWireConfig {
  const parsed = BranchWireConfigSchema.safeParse(config);
  if (!parsed.success) {
    const issues: ManifestIssue[] = parsed.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? `/${issue.path.join("/")}` : "/",
      message: issue.message,
    }));
    throw new ManifestError(
      "BW_CONFIG_INVALID",
      `Invalid BranchWire configuration: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues,
    );
  }
  return parsed.data;
}

export type ClassificationSource =
  | "explicit_config"
  | "explicit_upstream"
  | "inferred_readonly"
  | "fail_closed_default";

export type ResolvedToolClassification =
  | {
      readonly tool: McpToolDefinition;
      readonly effectiveEffect: ToolEffect;
      readonly blockedInShadow: false;
      readonly source: Exclude<ClassificationSource, "fail_closed_default">;
      readonly manifest: BranchWireManifestV1;
    }
  | {
      readonly tool: McpToolDefinition;
      readonly effectiveEffect: "write_irreversible";
      readonly blockedInShadow: true;
      readonly source: "fail_closed_default";
      readonly manifest: undefined;
      readonly reason: string;
    };

const IMPLICIT_READONLY_MANIFEST: BranchWireManifestV1 = BranchWireManifestV1Schema.parse({
  version: "v1",
  effect: "read",
  mergeable: false,
});

function deriveCoherentAnnotations(
  existing: McpToolAnnotations | undefined,
  effectiveEffect: ToolEffect,
): McpToolAnnotations {
  if (effectiveEffect === "read") {
    return {
      ...existing,
      readOnlyHint: true,
      destructiveHint: false,
    };
  }
  if (effectiveEffect === "write_irreversible") {
    return {
      ...existing,
      readOnlyHint: false,
      destructiveHint: true,
    };
  }
  return {
    ...existing,
    readOnlyHint: false,
  };
}

function classifySingleTool(
  rawTool: unknown,
  configOverlay: BranchWireManifestV1 | undefined,
): ResolvedToolClassification {
  const parsedTool = McpToolDefinitionSchema.safeParse(rawTool);
  if (!parsedTool.success) {
    const issues: ManifestIssue[] = parsedTool.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? `/${issue.path.join("/")}` : "/",
      message: issue.message,
    }));
    throw new ManifestError(
      "BW_MANIFEST_INVALID",
      `Invalid MCP tool definition: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues,
    );
  }

  const tool = parsedTool.data;
  const manifest = configOverlay ?? tool["x-dryrail"] ?? tool["x-branchwire"];

  if (manifest !== undefined) {
    const source: ClassificationSource =
      configOverlay !== undefined ? "explicit_config" : "explicit_upstream";
    const enrichedTool: McpToolDefinition = {
      ...tool,
      annotations: deriveCoherentAnnotations(tool.annotations, manifest.effect),
      "x-dryrail": manifest,
      "x-branchwire": manifest,
    };
    return {
      tool: enrichedTool,
      effectiveEffect: manifest.effect,
      blockedInShadow: false,
      source,
      manifest,
    };
  }

  // Fail-closed default policy:
  // - readOnlyHint: true (and destructiveHint !== true) => inferred read
  // - anything else (destructiveHint !== false) => treated as write_irreversible & blocked in shadow
  const isReadOnly =
    tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true;
  if (isReadOnly) {
    const enrichedTool: McpToolDefinition = {
      ...tool,
      annotations: deriveCoherentAnnotations(tool.annotations, "read"),
    };
    return {
      tool: enrichedTool,
      effectiveEffect: "read",
      blockedInShadow: false,
      source: "inferred_readonly",
      manifest: IMPLICIT_READONLY_MANIFEST,
    };
  }

  return {
    tool: {
      ...tool,
      annotations: deriveCoherentAnnotations(tool.annotations, "write_irreversible"),
    },
    effectiveEffect: "write_irreversible",
    blockedInShadow: true,
    source: "fail_closed_default",
    manifest: undefined,
    reason: `Tool "${tool.name}" lacks an x-dryrail manifest and is not explicitly marked readOnlyHint: true (fail-closed).`,
  };
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface SchemaPropertyConstraints {
  readonly properties: Readonly<Record<string, unknown>> | undefined;
  readonly allowAdditional: boolean;
  readonly required: readonly string[];
}

function getSchemaConstraints(
  inputSchema: Readonly<Record<string, unknown>>,
): SchemaPropertyConstraints {
  const properties = isPlainRecord(inputSchema["properties"])
    ? inputSchema["properties"]
    : undefined;
  const allowAdditional = inputSchema["additionalProperties"] === true;
  const required = Array.isArray(inputSchema["required"])
    ? inputSchema["required"].filter((item): item is string => typeof item === "string")
    : [];
  return { properties, allowAdditional, required };
}

function extractArgRootKeys(template: unknown): readonly string[] {
  const keys: string[] = [];
  for (const expr of extractTemplateExpressions(template)) {
    if (expr.kind === "pointer" && expr.root === "args") {
      const tokens = parseJsonPointer(expr.pointer);
      const first = tokens[0];
      if (first !== undefined) {
        keys.push(first);
      }
    }
  }
  return keys;
}

function validateArgsTemplatesAgainstSchema(
  issues: ManifestIssue[],
  template: unknown,
  inputSchema: Readonly<Record<string, unknown>>,
  issuePath: string,
  toolName: string,
): void {
  const { properties, allowAdditional } = getSchemaConstraints(inputSchema);
  if (properties === undefined || allowAdditional) {
    return;
  }
  for (const argKey of extractArgRootKeys(template)) {
    if (!Object.hasOwn(properties, argKey)) {
      issues.push({
        path: issuePath,
        message: `Template references "args.${argKey}", which is not declared in "${toolName}" inputSchema.properties.`,
      });
    }
  }
}

/**
 * Validates server-wide cross-tool invariants:
 * - `compensateWith.tool` exists on the same server (and is not the tool itself).
 * - `preFlightRead.tool` exists on the same server and resolves to effect `read`.
 * - `idempotency.strategy === "dedupe_read"` references an existing `read` tool on the same server.
 * - `{{ args.* }}` template variables exist on the tool's own `inputSchema.properties` (when closed/declared).
 * - `idPointer` root segment exists in closed `outputSchema.properties` when declared.
 * - `compensateWith.args` keys match the compensator's `inputSchema` (properties and `required`) and satisfy
 *   any `args.*` variables required by the compensator's own `preFlightRead`.
 */
function validateServerCrossReferences(
  serverId: string,
  classifications: ReadonlyMap<string, ResolvedToolClassification>,
): void {
  const issues: ManifestIssue[] = [];

  for (const [toolName, entry] of classifications) {
    if (entry.blockedInShadow) {
      continue;
    }
    const manifest = entry.manifest;
    const ownSchema = entry.tool.inputSchema;

    if (manifest.idPointer !== undefined) {
      const idSegments = parseJsonPointer(manifest.idPointer);
      const idRoot = idSegments[0];
      if (manifest.operation === "insert" && idRoot === undefined) {
        issues.push({
          path: `/${serverId}/${toolName}/idPointer`,
          message: `Write operation "insert" on "${toolName}" must declare a non-root idPointer (e.g. "/id").`,
        });
      } else if (idRoot !== undefined && isPlainRecord(entry.tool.outputSchema)) {
        const outConstraints = getSchemaConstraints(entry.tool.outputSchema);
        if (outConstraints.properties !== undefined && !outConstraints.allowAdditional) {
          if (!Object.hasOwn(outConstraints.properties, idRoot)) {
            issues.push({
              path: `/${serverId}/${toolName}/idPointer`,
              message: `idPointer "${manifest.idPointer}" references "${idRoot}", which is not declared in "${toolName}" outputSchema.properties.`,
            });
          }
        }
      }
    }

    if (manifest.projection !== undefined) {
      validateArgsTemplatesAgainstSchema(
        issues,
        manifest.projection.template,
        ownSchema,
        `/${serverId}/${toolName}/projection/template`,
        toolName,
      );
    }

    if (manifest.preFlightRead !== undefined) {
      validateArgsTemplatesAgainstSchema(
        issues,
        manifest.preFlightRead.args,
        ownSchema,
        `/${serverId}/${toolName}/preFlightRead/args`,
        toolName,
      );
    }

    if (manifest.idempotency?.strategy === "dedupe_read") {
      validateArgsTemplatesAgainstSchema(
        issues,
        manifest.idempotency.args,
        ownSchema,
        `/${serverId}/${toolName}/idempotency/args`,
        toolName,
      );
    }

    if (manifest.monetary !== undefined && manifest.monetary.source === "args") {
      const { properties, allowAdditional } = getSchemaConstraints(ownSchema);
      if (properties !== undefined && !allowAdditional) {
        const segments = parseJsonPointer(manifest.monetary.amountPointer);
        const rootKey = segments[0];
        if (rootKey === undefined || !Object.hasOwn(properties, rootKey)) {
          issues.push({
            path: `/${serverId}/${toolName}/monetary/amountPointer`,
            message: `Monetary amountPointer "${manifest.monetary.amountPointer}" references "${rootKey ?? ""}", which is not declared in "${toolName}" inputSchema.properties.`,
          });
        } else {
          const propSchema = properties[rootKey];
          const propType = isPlainRecord(propSchema) ? propSchema["type"] : undefined;
          if (segments.length === 1 && propType !== undefined) {
            const declaredTypes = Array.isArray(propType) ? propType : [propType];
            if (!declaredTypes.includes("number") && !declaredTypes.includes("integer")) {
              issues.push({
                path: `/${serverId}/${toolName}/monetary/amountPointer`,
                message: `Monetary amountPointer "${manifest.monetary.amountPointer}" targets property "${rootKey}" with non-numeric schema type "${String(propType)}".`,
              });
            }
          }
        }
      }
    }

    if (manifest.compensateWith !== undefined) {
      validateArgsTemplatesAgainstSchema(
        issues,
        manifest.compensateWith.args,
        ownSchema,
        `/${serverId}/${toolName}/compensateWith/args`,
        toolName,
      );

      const targetName = manifest.compensateWith.tool;
      if (targetName === toolName) {
        issues.push({
          path: `/${serverId}/${toolName}/compensateWith/tool`,
          message: `Tool "${toolName}" cannot compensate with itself.`,
        });
      } else {
        const target = classifications.get(targetName);
        if (target === undefined) {
          issues.push({
            path: `/${serverId}/${toolName}/compensateWith/tool`,
            message: `Compensation tool "${targetName}" does not exist on server "${serverId}".`,
          });
        } else if (target.blockedInShadow) {
          issues.push({
            path: `/${serverId}/${toolName}/compensateWith/tool`,
            message: `Compensation tool "${targetName}" on server "${serverId}" has no x-branchwire manifest.`,
          });
        } else if (target.effectiveEffect === "read") {
          issues.push({
            path: `/${serverId}/${toolName}/compensateWith/tool`,
            message: `Compensation tool "${targetName}" on server "${serverId}" cannot have effect "read".`,
          });
        } else {
          const providedKeys = new Set(Object.keys(manifest.compensateWith.args));
          const targetConstraints = getSchemaConstraints(target.tool.inputSchema);

          if (targetConstraints.properties !== undefined && !targetConstraints.allowAdditional) {
            for (const key of providedKeys) {
              if (!Object.hasOwn(targetConstraints.properties, key)) {
                issues.push({
                  path: `/${serverId}/${toolName}/compensateWith/args/${key}`,
                  message: `Compensation arg "${key}" is not accepted by "${targetName}" inputSchema.properties.`,
                });
              }
            }
          }

          for (const requiredKey of targetConstraints.required) {
            if (!providedKeys.has(requiredKey)) {
              issues.push({
                path: `/${serverId}/${toolName}/compensateWith/args`,
                message: `Compensation for "${toolName}" omits required argument "${requiredKey}" of "${targetName}".`,
              });
            }
          }

          if (target.manifest.preFlightRead !== undefined) {
            for (const preflightArgKey of extractArgRootKeys(target.manifest.preFlightRead.args)) {
              if (!providedKeys.has(preflightArgKey)) {
                issues.push({
                  path: `/${serverId}/${toolName}/compensateWith/args`,
                  message: `Compensation tool "${targetName}" preFlightRead references "args.${preflightArgKey}", which is not produced by "${toolName}" compensateWith.args.`,
                });
              }
            }
          }
        }
      }
    }

    if (manifest.preFlightRead !== undefined) {
      const readToolName = manifest.preFlightRead.tool;
      const readTarget = classifications.get(readToolName);
      if (readTarget === undefined) {
        issues.push({
          path: `/${serverId}/${toolName}/preFlightRead/tool`,
          message: `Pre-flight read tool "${readToolName}" does not exist on server "${serverId}".`,
        });
      } else if (readTarget.effectiveEffect !== "read") {
        issues.push({
          path: `/${serverId}/${toolName}/preFlightRead/tool`,
          message: `Pre-flight read tool "${readToolName}" on server "${serverId}" must have effect "read", got "${readTarget.effectiveEffect}".`,
        });
      }
    }

    if (manifest.idempotency?.strategy === "dedupe_read") {
      const dedupeToolName = manifest.idempotency.tool;
      const dedupeTarget = classifications.get(dedupeToolName);
      if (dedupeTarget === undefined) {
        issues.push({
          path: `/${serverId}/${toolName}/idempotency/tool`,
          message: `Idempotency dedupe_read tool "${dedupeToolName}" does not exist on server "${serverId}".`,
        });
      } else if (dedupeTarget.effectiveEffect !== "read") {
        issues.push({
          path: `/${serverId}/${toolName}/idempotency/tool`,
          message: `Idempotency dedupe_read tool "${dedupeToolName}" on server "${serverId}" must have effect "read", got "${dedupeTarget.effectiveEffect}".`,
        });
      }
    }
  }

  if (issues.length > 0) {
    throw new ManifestError(
      "BW_MANIFEST_SERVER_VALIDATION",
      `Server manifest cross-validation failed for "${serverId}": ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`,
      issues,
    );
  }
}

/**
 * Registry that merges operator-configured `x-branchwire` manifests over upstream MCP `tools/list`
 * catalogs, validates server-wide cross-references, and enforces the fail-closed shadow policy.
 */
export class ManifestRegistry {
  readonly config: BranchWireConfig;
  private readonly servers = new Map<string, Map<string, ResolvedToolClassification>>();
  private readonly optionalServerTools = new Map<string, Set<string>>();

  constructor(config: BranchWireConfigInput | BranchWireConfig = {}) {
    this.config = defineConfig(config);
  }

  /**
   * Marks preset-derived tool entries as optional for `serverId` so partial upstream
   * tool subsets do not fail `overlayServerTools` while explicit user overlays stay strict.
   */
  markOptionalServerTools(serverId: string, toolNames: Iterable<string>): void {
    const existing = this.optionalServerTools.get(serverId) ?? new Set<string>();
    for (const name of toolNames) {
      existing.add(name);
    }
    this.optionalServerTools.set(serverId, existing);
  }

  /**
   * Registers and validates the upstream `tools/list` catalog for a server, applying any configured overlays.
   */
  overlayServerTools(
    serverId: string,
    upstreamTools: readonly unknown[],
  ): readonly ResolvedToolClassification[] {
    const serverConfig = this.config.servers[serverId];
    const classified = new Map<string, ResolvedToolClassification>();

    for (const rawTool of upstreamTools) {
      const nameCandidate =
        rawTool !== null &&
        typeof rawTool === "object" &&
        typeof (rawTool as Record<string, unknown>)["name"] === "string"
          ? ((rawTool as Record<string, unknown>)["name"] as string)
          : undefined;

      const overlay = nameCandidate !== undefined ? serverConfig?.tools[nameCandidate] : undefined;
      const entry = classifySingleTool(rawTool, overlay);
      if (classified.has(entry.tool.name)) {
        throw new ManifestError(
          "BW_MANIFEST_SERVER_VALIDATION",
          `Duplicate tool name "${entry.tool.name}" in upstream catalog for server "${serverId}".`,
        );
      }
      classified.set(entry.tool.name, entry);
    }

    // Also surface any configured manifests whose tool is missing from upstream tools/list.
    const optionalTools = this.optionalServerTools.get(serverId);
    if (serverConfig !== undefined) {
      for (const configuredToolName of Object.keys(serverConfig.tools)) {
        if (!classified.has(configuredToolName) && !optionalTools?.has(configuredToolName)) {
          throw new ManifestError(
            "BW_MANIFEST_SERVER_VALIDATION",
            `Configured manifest for "${configuredToolName}" on server "${serverId}" does not match any tool exposed by upstream tools/list.`,
          );
        }
      }
    }

    validateServerCrossReferences(serverId, classified);
    this.servers.set(serverId, classified);
    return [...classified.values()];
  }

  /**
   * Resolves a single tool classification for `(serverId, toolName)`.
   */
  resolveTool(serverId: string, toolName: string): ResolvedToolClassification | undefined {
    return this.servers.get(serverId)?.get(toolName);
  }

  /**
   * Asserts that a tool can be invoked in `shadow` mode, throwing `BW_TOOL_BLOCKED_SHADOW` if fail-closed.
   */
  assertShadowAllowed(
    serverId: string,
    toolName: string,
  ): Exclude<ResolvedToolClassification, { blockedInShadow: true }> {
    const resolved = this.resolveTool(serverId, toolName);
    if (resolved === undefined) {
      throw new ManifestError(
        "BW_TOOL_BLOCKED_SHADOW",
        `Tool "${toolName}" is not registered on server "${serverId}" (fail-closed).`,
      );
    }
    if (resolved.blockedInShadow) {
      throw new ManifestError("BW_TOOL_BLOCKED_SHADOW", resolved.reason);
    }
    return resolved;
  }

  /**
   * Returns the overlaid `tools/list` definitions with coherent MCP annotations.
   */
  toMcpToolsList(serverId: string): readonly McpToolDefinition[] {
    const entries = this.servers.get(serverId);
    if (entries === undefined) {
      return [];
    }
    return [...entries.values()].map((entry) => entry.tool);
  }
}
