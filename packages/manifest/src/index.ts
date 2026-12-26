export { type CliIo, runManifestCli } from "./cli-runner.js";
export {
  type ConformanceReport,
  type ConformanceTargetType,
  type ConformanceToolSummary,
  formatConformanceReport,
  type ValidateDocumentOptions,
  type ValidateTargetOptions,
  validateManifestDocument,
  validateManifestTarget,
} from "./conformance.js";
export {
  ManifestError,
  type ManifestErrorCode,
  type ManifestIssue,
} from "./errors.js";
export {
  formatInferSummary,
  type InferInputSource,
  type InferManifestOptions,
  type InferManifestResult,
  type InferredToolSummary,
  type InferTargetOptions,
  inferManifestFromTools,
  inferManifestTarget,
} from "./infer.js";
export {
  FORBIDDEN_OBJECT_KEYS,
  formatJsonPointer,
  getByJsonPointer,
  isValidJsonPointer,
  type JsonPointerLookupResult,
  parseJsonPointer,
} from "./json-pointer.js";
export { fetchMcpToolsList } from "./mcp-fetch.js";
export { convertOpenApiToMcpTools, isOpenApiDocument } from "./openapi-infer.js";
export {
  BUILTIN_MANIFEST_PRESETS,
  getManifestPreset,
  listManifestPresets,
  type ManifestPreset,
  type ManifestPresetCategory,
  type ManifestPresetSnapshotContract,
  type ManifestPresetSummary,
} from "./presets/index.js";
export {
  type BranchWireConfig,
  type BranchWireConfig as DryRailConfig,
  type BranchWireConfigInput,
  type BranchWireConfigInput as DryRailConfigInput,
  BranchWireConfigSchema,
  type ClassificationSource,
  defineConfig,
  ManifestRegistry,
  type ResolvedToolClassification,
  type ServerManifestConfig,
  ServerManifestConfigSchema,
} from "./registry.js";
export {
  BranchNativeSchema,
  type BranchNativeSpec,
  type BranchWireManifestV1,
  type BranchWireManifestV1 as DryRailManifestV1,
  type BranchWireManifestV1Input,
  type BranchWireManifestV1Input as DryRailManifestV1Input,
  BranchWireManifestV1Schema,
  type CompensateWith,
  CompensateWithSchema,
  EntityTypeSchema,
  exportManifestJsonSchema,
  IdempotencySchema,
  type IdempotencySpec,
  JsonPointerSchema,
  type ListSemantics,
  ListSemanticsSchema,
  MANIFEST_JSON_SCHEMA_ID,
  MANIFEST_SCHEMA_VERSION,
  type ManifestReviewStatus,
  ManifestReviewStatusSchema,
  type McpToolAnnotations,
  McpToolAnnotationsSchema,
  type McpToolDefinition,
  type McpToolDefinitionInput,
  McpToolDefinitionSchema,
  MonetarySchema,
  type MonetarySpec,
  type PreFlightAssertion,
  PreFlightAssertionSchema,
  type PreFlightRead,
  PreFlightReadSchema,
  ProjectionSchema,
  type ProjectionSpec,
  parseManifest,
  type ReadSemantics,
  ReadSemanticsSchema,
  type ToolEffect,
  ToolEffectSchema,
  type WriteOperation,
  WriteOperationSchema,
} from "./schema.js";
export { fetchMcpToolsListStdio, parseStdioCommand } from "./stdio-fetch.js";
export {
  type CompiledTemplateExpr,
  type EvaluateTemplateOptions,
  evaluateTemplate,
  extractTemplateExpressions,
  type MissingStrategy,
  parseTemplateExpression,
  type TemplateContext,
  type TemplateRoot,
  validateTemplate,
} from "./template.js";
export { parseJsonOrYaml } from "./yaml-parse.js";

export const PACKAGE_INFO = {
  name: "@dryrail/manifest",
  version: "0.3.0",
  specVersion: "v1",
} as const;
