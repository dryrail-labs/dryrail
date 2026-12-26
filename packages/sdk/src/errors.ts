export type BranchWireSdkErrorCode =
  | "BW_SDK_CONFIG_INVALID"
  | "BW_SDK_HTTP_ERROR"
  | "BW_SDK_NETWORK_ERROR"
  | "BW_SDK_PARSE_ERROR";

/**
 * Typed client SDK error wrapping gateway `BW_*` errors or transport failures.
 */
export class BranchWireSdkError extends Error {
  readonly code: BranchWireSdkErrorCode | string;
  readonly statusCode: number;
  readonly requestId: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: BranchWireSdkErrorCode | string,
    statusCode: number,
    message: string,
    options?: {
      readonly requestId?: string | undefined;
      readonly retryAfterSeconds?: number | undefined;
      readonly details?: Readonly<Record<string, unknown>> | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BranchWireSdkError";
    this.code = code;
    this.statusCode = statusCode;
    this.requestId = options?.requestId;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.details = options?.details ?? {};
  }

  isRateLimited(): boolean {
    return (
      this.statusCode === 429 ||
      this.code === "BW_RATE_LIMITED" ||
      this.code === "BW_TENANT_QUOTA_EXCEEDED"
    );
  }
}
