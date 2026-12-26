/**
 * Stable BranchWire error codes emitted by `@branchwire/manifest`.
 */
export type ManifestErrorCode =
  | "BW_MANIFEST_INVALID"
  | "BW_MANIFEST_SERVER_VALIDATION"
  | "BW_JSON_POINTER_INVALID"
  | "BW_TEMPLATE_SYNTAX_ERROR"
  | "BW_TEMPLATE_SECURITY_ERROR"
  | "BW_TEMPLATE_MISSING_VALUE"
  | "BW_TEMPLATE_TYPE_ERROR"
  | "BW_TOOL_BLOCKED_SHADOW"
  | "BW_CONFIG_INVALID";

export interface ManifestIssue {
  readonly path: string;
  readonly message: string;
}

/**
 * Typed domain error for manifest validation, template evaluation, and fail-closed policy enforcement.
 */
export class ManifestError extends Error {
  readonly code: ManifestErrorCode;
  readonly issues: readonly ManifestIssue[];

  constructor(
    code: ManifestErrorCode,
    message: string,
    issues: readonly ManifestIssue[] = [],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ManifestError";
    this.code = code;
    this.issues = issues;
  }
}
