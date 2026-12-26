export type BranchMode = "shadow" | "commit";
export type BranchRetentionMode = "standard" | "ephemeral";
export type BranchStatus = "open" | "sealed" | "committing" | "discarded" | "committed" | "failed";
export type GatewayMcpMode = "shadow" | "commit" | "passthrough";
export type TenantTier = "free" | "pro" | "enterprise";

export interface ZdrReceiptDto {
  readonly id: string;
  readonly tenantId: string;
  readonly branchId: string;
  readonly planHash: string;
  readonly retentionMode: BranchRetentionMode;
  readonly stepCount: number;
  readonly finalStatus: string;
  readonly decisionModelProvider?: string | null;
  readonly decisionModelZdrCompliant?: boolean | null;
  readonly dekKeyId: string;
  readonly cryptoShredded: boolean;
  readonly ciphertextRowsDeleted: boolean;
  readonly purgedAt: number;
  readonly memoryPurgeConfirmed?: boolean;
  readonly createdAt: number;
  readonly signatureAlgorithm: "Ed25519";
  readonly publicKeyId: string;
  readonly signaturePayload: string;
  readonly signature: string;
}

export interface ZdrPublicKeyEntryDto {
  readonly publicKeyId: string;
  readonly algorithm: "Ed25519";
  readonly publicKeyPem: string;
  readonly publicKeyBase64Url: string;
  readonly createdAt: number;
  readonly active: boolean;
}

export interface ZdrPublicKeySetDto {
  readonly keys: readonly ZdrPublicKeyEntryDto[];
}

export interface BranchDto {
  readonly id: string;
  readonly tenantId?: string;
  readonly parentId: string | null;
  readonly mode: BranchMode;
  readonly status: BranchStatus;
  readonly retentionMode?: BranchRetentionMode;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
}

export interface LedgerEntryDto {
  readonly id?: string;
  readonly branchId: string;
  readonly seq: number;
  readonly server: string;
  readonly tool: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly effect: string;
  readonly symbolicId?: string | null;
  readonly status?: string;
  readonly preflight?: Readonly<Record<string, unknown>> | null;
  readonly createdAt: number;
}

export interface OverlayEntityDto {
  readonly branchId: string;
  readonly entityType: string;
  readonly key: string;
  readonly op: "insert" | "update" | "delete" | "action";
  readonly projection: Readonly<Record<string, unknown>>;
  readonly updatedAt: number;
}

export interface ReadSnapshotDto {
  readonly branchId: string;
  readonly server: string;
  readonly tool: string;
  readonly argsHash: string;
  readonly result: unknown;
  readonly capturedAt: number;
}

export interface BranchInspectDto {
  readonly branch: BranchDto;
  readonly ledger: readonly LedgerEntryDto[];
  readonly overlay: readonly OverlayEntityDto[];
  readonly snapshots: readonly ReadSnapshotDto[];
}

export interface PlanStepDto {
  readonly stepId: string;
  readonly seq: number;
  readonly server: string;
  readonly tool: string;
  readonly effect: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly dependsOn: readonly string[];
  readonly symbolicId?: string | null;
}

export interface PlanDiffDto {
  readonly planId: string;
  readonly branchId: string;
  readonly version: number;
  readonly hash: string;
  readonly createdAt: number;
  readonly sealed: boolean;
  readonly newlySealed: boolean;
  readonly branch: BranchDto;
  readonly dag: Readonly<Record<string, unknown>>;
  readonly diff: Readonly<Record<string, unknown>>;
  readonly steps: readonly PlanStepDto[];
  readonly markdown: string;
}

export interface PolicyRuleResultDto {
  readonly ruleId: string;
  readonly ruleName: string;
  readonly outcome: "pass" | "veto" | "require_human";
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface DecisionRecordDto {
  readonly id: string;
  readonly tenantId?: string;
  readonly planId: string;
  readonly planHash: string;
  readonly verdict: "approved" | "rejected" | "needs_human";
  readonly source: "policy_gate" | "model" | "human" | "best_of_n";
  readonly policyResults: unknown;
  readonly riskFlags?: readonly string[];
  readonly pendingDiscardBranchIds?: readonly string[];
  readonly decisionModelProvider?: string | null;
  readonly decisionModelZdrCompliant?: boolean | null;
  readonly modelScore: number | null;
  readonly reason: string | null;
  readonly actor: string;
  readonly createdAt: number;
}

export interface EvaluatePlanResponseDto {
  readonly decision: DecisionRecordDto;
  readonly approvalToken?: string;
  readonly evaluation: {
    readonly planId: string;
    readonly branchId: string;
    readonly planHash: string;
    readonly verdict: "approved" | "rejected" | "needs_human";
    readonly policyResults: readonly PolicyRuleResultDto[];
    readonly vetoedByRules: readonly string[];
    readonly humanRequiredByRules: readonly string[];
    readonly modelEvaluation: Readonly<Record<string, unknown>> | null;
    readonly modelSkippedDueToVeto: boolean;
    readonly modelScore: number | null;
    readonly reason: string;
  };
}

export interface SelectDecisionsResponseDto {
  readonly winnerPlanId: string;
  readonly winnerBranchId: string;
  readonly winnerPlanHash: string;
  readonly decision: DecisionRecordDto;
  readonly approvalToken?: string;
  readonly discardedPlanIds: readonly string[];
  readonly discardedBranchIds: readonly string[];
  readonly pendingDiscardBranchIds?: readonly string[];
  readonly evaluations: readonly Readonly<Record<string, unknown>>[];
  readonly reason: string;
}

export interface ApprovePlanResponseDto {
  readonly decision: DecisionRecordDto;
  readonly approvalToken: string;
  readonly planId: string;
  readonly branchId: string;
  readonly planHash: string;
  readonly policyResults: readonly PolicyRuleResultDto[];
}

export interface RejectPlanResponseDto {
  readonly decision: DecisionRecordDto;
  readonly planId: string;
  readonly branchId: string;
  readonly planHash: string;
  readonly branchStatus: BranchStatus;
}

export interface PlanDecisionAuditDto {
  readonly planId: string;
  readonly branchId: string;
  readonly planHash: string;
  readonly latest: DecisionRecordDto | null;
  readonly approvalValid: boolean;
  readonly invalidationReason?: string;
  readonly history: readonly DecisionRecordDto[];
}

export interface SagaStepEventDto {
  readonly id?: number;
  readonly runId: string;
  readonly stepId: string;
  readonly phase:
    | "started"
    | "succeeded"
    | "failed"
    | "compensation_started"
    | "compensated"
    | "compensation_failed";
  readonly idempotencyKey: string;
  readonly realId: string | null;
  readonly error: unknown | null;
  readonly createdAt: number;
}

export interface CommitBranchResponseDto {
  readonly committed: boolean;
  readonly status: "running" | "committed" | "compensating" | "compensated" | "stuck";
  readonly run: {
    readonly id: string;
    readonly tenantId?: string;
    readonly planId: string;
    readonly branchId: string;
    readonly status: "running" | "committed" | "compensating" | "compensated" | "stuck";
    readonly startedAt: number;
    readonly updatedAt: number;
    readonly report: Readonly<Record<string, unknown>> | null;
  };
  readonly branch: BranchDto;
  readonly events: readonly SagaStepEventDto[];
  readonly report: Readonly<Record<string, unknown>> | null;
  readonly zdrReceipt?: ZdrReceiptDto | null;
}

export type SagaSseEventDto =
  | {
      readonly type: "step_event";
      readonly branchId: string;
      readonly event: SagaStepEventDto;
    }
  | {
      readonly type: "run_finalized";
      readonly branchId: string;
      readonly runId: string;
      readonly planId: string;
      readonly status: "running" | "committed" | "compensating" | "compensated" | "stuck";
      readonly branchStatus: BranchStatus;
      readonly committed: boolean;
      readonly executedStepCount: number;
      readonly compensatedStepCount: number;
      readonly failureSummary: string | null;
      readonly finishedAt: number;
    };

export interface HealthzDto {
  readonly ok: boolean;
  readonly service: string;
  readonly era: string;
  readonly demoMode?: boolean;
  readonly upstreams: Readonly<Record<string, unknown>>;
}

export interface ManifestPresetSummaryDto {
  readonly id: string;
  readonly vendor: string;
  readonly version: string;
  readonly category: "revenue" | "operations" | "engineering";
  readonly displayName: string;
  readonly officialPackageOrUrl: string;
  readonly description: string;
  readonly toolCount: number;
  readonly effectCounts: {
    readonly read: number;
    readonly write_compensatable: number;
    readonly write_irreversible: number;
    readonly branch_native: number;
  };
  readonly toolNames: readonly string[];
}

export interface ManifestOverlayConfigDto {
  readonly url?: string;
  readonly tools: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface TenantUpstreamSummaryDto {
  readonly id: string;
  readonly tenantId: string;
  readonly serverId: string;
  readonly url: string;
  readonly hasAuthHeaders: boolean;
  readonly headerNames: readonly string[];
  readonly keyVersion: number;
  readonly allowPrivateNetwork: boolean;
  readonly isSandbox: boolean;
  readonly manifestPreset: string | null;
  readonly hasManifestOverlay: boolean;
  readonly overlayToolCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RegisterUpstreamInputDto {
  readonly serverId: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly allowPrivateNetwork?: boolean;
  readonly manifestPreset?: string | null;
  readonly manifestOverlay?: ManifestOverlayConfigDto | null;
}

export interface UpdateUpstreamInputDto {
  readonly url?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly allowPrivateNetwork?: boolean;
  readonly manifestPreset?: string | null;
  readonly manifestOverlay?: ManifestOverlayConfigDto | null;
}

export interface TestUpstreamResultDto {
  readonly ok: boolean;
  readonly tenantId: string;
  readonly serverId: string;
  readonly url: string;
  readonly latencyMs: number;
  readonly toolCount: number;
  readonly tools: ReadonlyArray<{
    readonly name: string;
    readonly effectiveEffect:
      | "read"
      | "write_compensatable"
      | "write_irreversible"
      | "branch_native";
    readonly blockedInShadow: boolean;
    readonly source:
      | "explicit_config"
      | "explicit_upstream"
      | "inferred_readonly"
      | "fail_closed_default";
  }>;
}

export interface DeleteUpstreamResponseDto {
  readonly deleted: true;
  readonly serverId: string;
}

export type WebhookFormat = "generic_hmac" | "slack_blocks";
export type WebhookEventType = "branch.needs_human" | "saga.finalized" | "saga.stuck";

export interface TenantWebhookSummaryDto {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly url: string;
  readonly format: WebhookFormat;
  readonly events: readonly WebhookEventType[];
  readonly allowPrivateNetwork: boolean;
  readonly enabled: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface CreateWebhookInputDto {
  readonly name: string;
  readonly url: string;
  readonly format?: WebhookFormat;
  readonly events?: readonly WebhookEventType[];
  readonly secret?: string;
  readonly allowPrivateNetwork?: boolean;
  readonly enabled?: boolean;
}

export interface CreatedWebhookResponseDto {
  readonly webhook: TenantWebhookSummaryDto;
  readonly signingSecret: string;
}

export interface DeleteWebhookResponseDto {
  readonly deleted: true;
  readonly id: string;
}

export interface TestWebhookResultDto {
  readonly ok: boolean;
  readonly webhookId: string;
  readonly format: WebhookFormat;
  readonly statusCode: number | null;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface TenantApiKeySummaryDto {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly keyPrefix: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
}

export interface CreatedApiKeyDto extends TenantApiKeySummaryDto {
  readonly key: string;
}

export interface CreateApiKeyInputDto {
  readonly name: string;
  readonly scopes?: readonly string[];
  readonly expiresAt?: number | null;
}

export interface RevokeApiKeyResponseDto {
  readonly revoked: true;
  readonly id: string;
  readonly revokedAt: number;
}

export interface TenantUsageSummaryDto {
  readonly tenantId: string;
  readonly tier: TenantTier;
  readonly dayUtc: string;
  readonly quotas: {
    readonly maxBranchesPerDay: number;
    readonly maxUpstreams: number;
    readonly maxShadowEntriesPerBranch: number;
    readonly maxConcurrentSagas: number;
    readonly rateLimitPerSec: number;
  };
  readonly usage: {
    readonly branchesToday: number;
    readonly upstreamsCount: number;
    readonly activeSagasCount: number;
  };
}

export interface TenantSignupInputDto {
  readonly name: string;
}

export interface TenantSignupResponseDto {
  readonly tenant: {
    readonly id: string;
    readonly name: string;
    readonly tier: TenantTier;
    readonly suspended: boolean;
    readonly createdAt: number;
    readonly updatedAt: number;
  };
  readonly quotas: {
    readonly tenantId: string;
    readonly maxBranchesPerDay: number;
    readonly maxUpstreams: number;
    readonly maxShadowEntriesPerBranch: number;
    readonly maxConcurrentSagas: number;
    readonly updatedAt: number;
  };
  readonly operatorKey: CreatedApiKeyDto;
  readonly agentKey: CreatedApiKeyDto;
  readonly sandboxUpstreams: ReadonlyArray<{
    readonly serverId: string;
    readonly url: string;
    readonly isSandbox: true;
  }>;
}

export interface BranchWireClientOptions {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}
