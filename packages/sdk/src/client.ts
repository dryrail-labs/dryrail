import { BranchWireSdkError } from "./errors.js";
import type {
  ApprovePlanResponseDto,
  BranchDto,
  BranchInspectDto,
  BranchMode,
  BranchRetentionMode,
  BranchStatus,
  BranchWireClientOptions,
  CommitBranchResponseDto,
  CreateApiKeyInputDto,
  CreatedApiKeyDto,
  CreatedWebhookResponseDto,
  CreateWebhookInputDto,
  DeleteUpstreamResponseDto,
  DeleteWebhookResponseDto,
  EvaluatePlanResponseDto,
  GatewayMcpMode,
  HealthzDto,
  ManifestPresetSummaryDto,
  PlanDecisionAuditDto,
  PlanDiffDto,
  RegisterUpstreamInputDto,
  RejectPlanResponseDto,
  RevokeApiKeyResponseDto,
  SagaSseEventDto,
  SelectDecisionsResponseDto,
  TenantApiKeySummaryDto,
  TenantSignupInputDto,
  TenantSignupResponseDto,
  TenantUpstreamSummaryDto,
  TenantUsageSummaryDto,
  TenantWebhookSummaryDto,
  TestUpstreamResultDto,
  TestWebhookResultDto,
  UpdateUpstreamInputDto,
  ZdrPublicKeySetDto,
  ZdrReceiptDto,
} from "./types.js";

export interface McpHeaderOptions {
  readonly branchId?: string;
  readonly mode?: GatewayMcpMode;
  readonly server?: string;
  readonly apiKey?: string;
}

/**
 * Builds standard DryRail MCP HTTP headers for agent requests.
 */
export function buildMcpHeaders(options: McpHeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (options.apiKey !== undefined && options.apiKey.length > 0) {
    headers["authorization"] = `Bearer ${options.apiKey}`;
  }
  if (options.branchId !== undefined && options.branchId.length > 0) {
    headers["x-dryrail-branch"] = options.branchId;
  }
  if (options.mode !== undefined) {
    headers["x-dryrail-mode"] = options.mode;
  }
  if (options.server !== undefined && options.server.length > 0) {
    headers["x-dryrail-server"] = options.server;
  }
  return headers;
}

/**
 * TypeScript client for the BranchWire Gateway REST and Stateless MCP APIs.
 */
export class BranchWireClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: BranchWireClientOptions) {
    if (options.baseUrl.trim().length === 0) {
      throw new BranchWireSdkError("BW_SDK_CONFIG_INVALID", 400, "baseUrl must be non-empty.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private buildUrl(path: string, query?: Readonly<Record<string, string | undefined>>): string {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query !== undefined) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          url.searchParams.set(k, v);
        }
      }
    }
    return url.toString();
  }

  private buildHeaders(extra?: Readonly<Record<string, string>>): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...extra,
    };
    if (this.apiKey !== undefined && this.apiKey.length > 0) {
      headers["authorization"] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async requestJson<T>(
    method: string,
    path: string,
    options?: {
      readonly body?: unknown;
      readonly query?: Readonly<Record<string, string | undefined>>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
    },
  ): Promise<T> {
    const url = this.buildUrl(path, options?.query);
    const headers = this.buildHeaders(
      options?.body !== undefined
        ? { "content-type": "application/json", ...options?.headers }
        : options?.headers,
    );
    const signal = options?.signal ?? AbortSignal.timeout(this.timeoutMs);

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method,
        headers,
        ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal,
      });
    } catch (err) {
      throw new BranchWireSdkError(
        "BW_SDK_NETWORK_ERROR",
        0,
        `Network request failed for ${method} ${path}`,
        { cause: err },
      );
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch (err) {
        if (!res.ok) {
          throw new BranchWireSdkError(
            "BW_SDK_HTTP_ERROR",
            res.status,
            `HTTP ${String(res.status)} on ${method} ${path}`,
            { cause: err },
          );
        }
        throw new BranchWireSdkError(
          "BW_SDK_PARSE_ERROR",
          res.status,
          `Invalid JSON response on ${method} ${path}`,
          { cause: err },
        );
      }
    }

    if (!res.ok) {
      const retryAfterRaw = res.headers.get("retry-after");
      const parsedRetryAfter =
        retryAfterRaw !== null && /^\d+$/.test(retryAfterRaw.trim())
          ? Number.parseInt(retryAfterRaw.trim(), 10)
          : undefined;
      const errObj =
        typeof parsed === "object" && parsed !== null && "error" in parsed
          ? (parsed as { error?: Record<string, unknown> }).error
          : undefined;
      const code = typeof errObj?.["code"] === "string" ? errObj["code"] : "BW_SDK_HTTP_ERROR";
      const message =
        typeof errObj?.["message"] === "string"
          ? errObj["message"]
          : `HTTP ${String(res.status)} on ${method} ${path}`;
      const requestId = typeof errObj?.["requestId"] === "string" ? errObj["requestId"] : undefined;
      const details =
        typeof errObj?.["details"] === "object" && errObj["details"] !== null
          ? (errObj["details"] as Record<string, unknown>)
          : {};
      const fallbackRetryAfter =
        parsedRetryAfter ??
        (typeof details["retryAfterSeconds"] === "number"
          ? details["retryAfterSeconds"]
          : undefined);
      throw new BranchWireSdkError(code, res.status, message, {
        requestId,
        retryAfterSeconds: fallbackRetryAfter,
        details,
      });
    }

    return parsed as T;
  }

  async healthz(signal?: AbortSignal): Promise<HealthzDto> {
    return this.requestJson<HealthzDto>("GET", "/healthz", signal !== undefined ? { signal } : {});
  }

  /**
   * Provisions a new Free-tier tenant, operator/agent API keys, quotas, and isolated sandbox upstreams.
   */
  async signup(
    input: TenantSignupInputDto,
    options?: { readonly signupSecret?: string },
  ): Promise<TenantSignupResponseDto> {
    return this.requestJson<TenantSignupResponseDto>("POST", "/v1/tenants/signup", {
      body: input,
      ...(options?.signupSecret !== undefined
        ? { headers: { "x-dryrail-signup-secret": options.signupSecret } }
        : {}),
    });
  }

  readonly manifestPresets = {
    list: async (): Promise<readonly ManifestPresetSummaryDto[]> => {
      const res = await this.requestJson<{ presets: readonly ManifestPresetSummaryDto[] }>(
        "GET",
        "/v1/manifest-presets",
      );
      return res.presets;
    },
  };

  readonly upstreams = {
    list: async (): Promise<readonly TenantUpstreamSummaryDto[]> => {
      const res = await this.requestJson<{ upstreams: readonly TenantUpstreamSummaryDto[] }>(
        "GET",
        "/v1/upstreams",
      );
      return res.upstreams;
    },
    create: async (input: RegisterUpstreamInputDto): Promise<TenantUpstreamSummaryDto> => {
      return this.requestJson<TenantUpstreamSummaryDto>("POST", "/v1/upstreams", { body: input });
    },
    register: async (input: RegisterUpstreamInputDto): Promise<TenantUpstreamSummaryDto> => {
      return this.requestJson<TenantUpstreamSummaryDto>("POST", "/v1/upstreams", { body: input });
    },
    update: async (
      serverId: string,
      input: UpdateUpstreamInputDto,
    ): Promise<TenantUpstreamSummaryDto> => {
      return this.requestJson<TenantUpstreamSummaryDto>(
        "PATCH",
        `/v1/upstreams/${encodeURIComponent(serverId)}`,
        { body: input },
      );
    },
    test: async (serverId: string): Promise<TestUpstreamResultDto> => {
      return this.requestJson<TestUpstreamResultDto>(
        "POST",
        `/v1/upstreams/${encodeURIComponent(serverId)}/test`,
        { body: {} },
      );
    },
    delete: async (serverId: string): Promise<DeleteUpstreamResponseDto> => {
      return this.requestJson<DeleteUpstreamResponseDto>(
        "DELETE",
        `/v1/upstreams/${encodeURIComponent(serverId)}`,
      );
    },
  };

  readonly webhooks = {
    list: async (): Promise<readonly TenantWebhookSummaryDto[]> => {
      const res = await this.requestJson<{ webhooks: readonly TenantWebhookSummaryDto[] }>(
        "GET",
        "/v1/webhooks",
      );
      return res.webhooks;
    },
    create: async (input: CreateWebhookInputDto): Promise<CreatedWebhookResponseDto> => {
      return this.requestJson<CreatedWebhookResponseDto>("POST", "/v1/webhooks", { body: input });
    },
    delete: async (webhookId: string): Promise<DeleteWebhookResponseDto> => {
      return this.requestJson<DeleteWebhookResponseDto>(
        "DELETE",
        `/v1/webhooks/${encodeURIComponent(webhookId)}`,
      );
    },
    test: async (webhookId: string): Promise<TestWebhookResultDto> => {
      return this.requestJson<TestWebhookResultDto>(
        "POST",
        `/v1/webhooks/${encodeURIComponent(webhookId)}/test`,
        { body: {} },
      );
    },
  };

  readonly keys = {
    list: async (): Promise<readonly TenantApiKeySummaryDto[]> => {
      const res = await this.requestJson<{ keys: readonly TenantApiKeySummaryDto[] }>(
        "GET",
        "/v1/keys",
      );
      return res.keys;
    },
    create: async (input: CreateApiKeyInputDto): Promise<CreatedApiKeyDto> => {
      return this.requestJson<CreatedApiKeyDto>("POST", "/v1/keys", { body: input });
    },
    revoke: async (keyId: string): Promise<RevokeApiKeyResponseDto> => {
      return this.requestJson<RevokeApiKeyResponseDto>(
        "DELETE",
        `/v1/keys/${encodeURIComponent(keyId)}`,
      );
    },
  };

  readonly usage = {
    get: async (): Promise<TenantUsageSummaryDto> => {
      return this.requestJson<TenantUsageSummaryDto>("GET", "/v1/usage");
    },
  };

  async createBranch(input?: {
    readonly id?: string;
    readonly mode?: BranchMode;
    readonly retentionMode?: BranchRetentionMode;
    readonly ttlMs?: number;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Promise<BranchDto> {
    return this.requestJson<BranchDto>("POST", "/branches", { body: input ?? {} });
  }

  async listBranches(filter?: {
    readonly status?: BranchStatus;
    readonly parentId?: string;
  }): Promise<readonly BranchDto[]> {
    const res = await this.requestJson<{ branches: readonly BranchDto[] }>("GET", "/branches", {
      query: {
        ...(filter?.status !== undefined ? { status: filter.status } : {}),
        ...(filter?.parentId !== undefined ? { parentId: filter.parentId } : {}),
      },
    });
    return res.branches;
  }

  async getBranch(branchId: string): Promise<BranchDto> {
    return this.requestJson<BranchDto>("GET", `/branches/${encodeURIComponent(branchId)}`);
  }

  async forkBranch(
    branchId: string,
    input?: {
      readonly id?: string;
      readonly ttlMs?: number;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): Promise<BranchDto> {
    return this.requestJson<BranchDto>("POST", `/branches/${encodeURIComponent(branchId)}/fork`, {
      body: input ?? {},
    });
  }

  async discardBranch(branchId: string): Promise<BranchDto> {
    return this.requestJson<BranchDto>("DELETE", `/branches/${encodeURIComponent(branchId)}`);
  }

  /**
   * Retrieves the payload-free cryptographic Zero-Retention purge receipt for an ephemeral branch.
   */
  async getZdrReceipt(branchId: string): Promise<ZdrReceiptDto> {
    return this.requestJson<ZdrReceiptDto>(
      "GET",
      `/branches/${encodeURIComponent(branchId)}/zdr-receipt`,
    );
  }

  async getZdrPublicKeys(signal?: AbortSignal): Promise<ZdrPublicKeySetDto> {
    return this.requestJson<ZdrPublicKeySetDto>(
      "GET",
      "/.well-known/dryrail-zdr-keys.json",
      signal !== undefined ? { signal } : undefined,
    );
  }

  async inspectBranch(branchId: string): Promise<BranchInspectDto> {
    return this.requestJson<BranchInspectDto>(
      "GET",
      `/branches/${encodeURIComponent(branchId)}/inspect`,
    );
  }

  async sealBranch(branchId: string): Promise<PlanDiffDto> {
    return this.requestJson<PlanDiffDto>("POST", `/branches/${encodeURIComponent(branchId)}/seal`);
  }

  async getBranchDiff(branchId: string): Promise<PlanDiffDto> {
    return this.requestJson<PlanDiffDto>("GET", `/branches/${encodeURIComponent(branchId)}/diff`);
  }

  async evaluatePlan(
    planId: string,
    input?: {
      readonly originalRequest?: string;
      readonly onBehalfOf?: string;
    },
  ): Promise<EvaluatePlanResponseDto> {
    return this.requestJson<EvaluatePlanResponseDto>(
      "POST",
      `/plans/${encodeURIComponent(planId)}/evaluate`,
      { body: input ?? {} },
    );
  }

  async selectBestOfN(input: {
    readonly planIds: readonly string[];
    readonly originalRequest?: string;
    readonly onBehalfOf?: string;
  }): Promise<SelectDecisionsResponseDto> {
    return this.requestJson<SelectDecisionsResponseDto>("POST", "/decisions/select", {
      body: input,
    });
  }

  async approvePlan(
    planId: string,
    input: {
      readonly expectedPlanHash: string;
      readonly reason?: string;
      readonly onBehalfOf?: string;
    },
  ): Promise<ApprovePlanResponseDto> {
    return this.requestJson<ApprovePlanResponseDto>(
      "POST",
      `/plans/${encodeURIComponent(planId)}/approve`,
      { body: input },
    );
  }

  async rejectPlan(
    planId: string,
    input?: {
      readonly reason?: string;
      readonly expectedPlanHash?: string;
      readonly discardBranch?: boolean;
      readonly onBehalfOf?: string;
    },
  ): Promise<RejectPlanResponseDto> {
    return this.requestJson<RejectPlanResponseDto>(
      "POST",
      `/plans/${encodeURIComponent(planId)}/reject`,
      { body: input ?? {} },
    );
  }

  async getPlanDecisions(planId: string): Promise<PlanDecisionAuditDto> {
    return this.requestJson<PlanDecisionAuditDto>(
      "GET",
      `/plans/${encodeURIComponent(planId)}/decisions`,
    );
  }

  async commitBranch(
    branchId: string,
    input?: { readonly approvalToken?: string },
  ): Promise<CommitBranchResponseDto> {
    return this.requestJson<CommitBranchResponseDto>(
      "POST",
      `/branches/${encodeURIComponent(branchId)}/commit`,
      { body: input ?? {} },
    );
  }

  async getCommitStatus(branchId: string): Promise<CommitBranchResponseDto> {
    return this.requestJson<CommitBranchResponseDto>(
      "GET",
      `/branches/${encodeURIComponent(branchId)}/commit`,
    );
  }

  async simulateStep3Failure(): Promise<{
    readonly ok: boolean;
    readonly armed: boolean;
    readonly mode: string;
    readonly tool: string;
  }> {
    return this.requestJson("POST", "/demo/simulate-step3-failure", { body: {} });
  }

  /**
   * Streams live Saga step events and terminal status over SSE from `GET /branches/:id/commit/events`.
   */
  async streamCommitEvents(
    branchId: string,
    onEvent: (event: SagaSseEventDto) => void,
    options?: { readonly signal?: AbortSignal },
  ): Promise<void> {
    const url = this.buildUrl(`/branches/${encodeURIComponent(branchId)}/commit/events`);
    const headers = this.buildHeaders({ accept: "text/event-stream" });

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: "GET",
        headers,
        ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        return;
      }
      throw new BranchWireSdkError("BW_SDK_NETWORK_ERROR", 0, "SSE connection failed", {
        cause: err,
      });
    }

    if (!res.ok) {
      const text = await res.text();
      throw new BranchWireSdkError(
        "BW_SDK_HTTP_ERROR",
        res.status,
        `SSE stream failed with HTTP ${String(res.status)}: ${text.slice(0, 200)}`,
      );
    }

    if (res.body === null) {
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const rawBlock = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.dispatchSseBlock(rawBlock, onEvent);
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (err) {
      if (!options?.signal?.aborted) {
        throw new BranchWireSdkError("BW_SDK_NETWORK_ERROR", 0, "SSE stream interrupted", {
          cause: err,
        });
      }
    } finally {
      reader.releaseLock();
    }
  }

  private dispatchSseBlock(rawBlock: string, onEvent: (event: SagaSseEventDto) => void): void {
    const dataLines: string[] = [];
    for (const line of rawBlock.split("\n")) {
      const trimmed = line.trimEnd();
      if (trimmed.length === 0 || trimmed.startsWith(":")) {
        continue;
      }
      if (trimmed.startsWith("data:")) {
        dataLines.push(trimmed.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join("\n");
    const parsed = JSON.parse(payload) as SagaSseEventDto;
    onEvent(parsed);
  }

  /**
   * Builds a branch-scoped Stateless MCP URL ready for standard MCP clients
   * (Claude Desktop, Cursor, Windsurf, VS Code Copilot) without dynamic headers.
   */
  getBranchMcpUrl(branchId: string, serverId?: string): string {
    const normalizedBranch = branchId.trim();
    if (normalizedBranch.length === 0 || /[\s/\\]/.test(normalizedBranch)) {
      throw new BranchWireSdkError(
        "BW_SDK_INVALID_INPUT",
        400,
        "branchId must be a non-empty identifier without whitespace or slashes.",
      );
    }
    const encodedBranch = encodeURIComponent(normalizedBranch);
    if (serverId !== undefined) {
      const normalizedServer = serverId.trim();
      if (normalizedServer.length === 0 || /[\s/\\]/.test(normalizedServer)) {
        throw new BranchWireSdkError(
          "BW_SDK_INVALID_INPUT",
          400,
          "serverId must be a non-empty identifier without whitespace or slashes.",
        );
      }
      const encodedServer = encodeURIComponent(normalizedServer);
      return `${this.baseUrl}/b/${encodedBranch}/mcp/${encodedServer}`;
    }
    return `${this.baseUrl}/b/${encodedBranch}/mcp`;
  }

  async callMcp(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: McpHeaderOptions & { readonly id?: string | number },
  ): Promise<unknown> {
    const path =
      options?.server !== undefined && options.server.length > 0
        ? `/mcp/${encodeURIComponent(options.server)}`
        : "/mcp";
    const headers = buildMcpHeaders({
      ...(options?.branchId !== undefined ? { branchId: options.branchId } : {}),
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      ...(options?.server !== undefined ? { server: options.server } : {}),
      ...(this.apiKey !== undefined ? { apiKey: this.apiKey } : {}),
    });
    return this.requestJson("POST", path, {
      headers,
      body: {
        jsonrpc: "2.0",
        id: options?.id ?? 1,
        method,
        params,
      },
    });
  }
}
