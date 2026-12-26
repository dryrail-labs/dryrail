# BranchWire Guarantees and Limits

This document states precisely what BranchWire `v0.2.0` guarantees across `shadow` exploration, `branch_native` database isolation, plan compilation, decision governance, durable Saga commits, pilot SaaS adapters, multi-tenant PostgreSQL RLS, verifiable Crypto-Shredded ZDR, multi-replica cluster coherence, and UI/Harness controls, and where explicit boundaries exist.

## 1. Core Isolation Guarantees

1. **Zero Upstream Writes in Shadow Mode:**
   - Every tool lacking an `x-branchwire` manifest and not explicitly marked `readOnlyHint: true` (with `destructiveHint !== true`) is blocked fail-closed (`BW_TOOL_BLOCKED_SHADOW`).
   - Only tools resolving to `effect: "read"` may invoke an upstream read fetcher via `SnapshotReadCache` or `RyowReader`. Tools with `write_compensatable` or `write_irreversible` are recorded in `ShadowLedger` and projected into `overlay_entities` with zero upstream calls.
2. **Strict Branch Isolation:**
   - Branches never observe sibling overlays, snapshots, or ledger entries.
   - `BranchService.fork(parentId)` atomically copies `read_snapshots`, `overlay_entities`, and `ledger_entries` into the child branch (`ADR-0004`). Post-fork reads and writes are isolated per branch.
3. **No Symbolic Reference (`$ref`) Leakage:**
   - Symbolic IDs (`$ref:<branchId>:<entityType>:<n>`) are never forwarded to upstream MCP servers in reads or shadow writes.
   - Cross-branch, malformed, type-mismatched, or deleted `$ref` values in shadow writes or unmodeled read arguments are rejected with `BW_INVALID_REF` before any upstream call.
4. **Repeatable Reads per Branch:**
   - `SnapshotReadCache` keys upstream reads by `sha256(canonicalizeJson([server, tool, args]))` (RFC 8785 JCS) and pins the first result plus `capturedAt` per branch.

## 2. Read-Your-Own-Writes (RYOW) Guarantees

`RyowReader` composes pinned upstream snapshots with the branch's `overlay_entities` according to the tool's `x-branchwire` manifest (`readSemantics` or `listSemantics`):

| Read Pattern                                 | Manifest Requirement                           | Guaranteed Behavior                                                                                                                                                                              | `_branchwire.ryow`                                          |
| -------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `get_*` by `$ref`                            | `readSemantics`                                | Resolved 100% from branch overlay (0 upstream calls). Deleted `$ref` returns MCP `isError: true` (`not_found`).                                                                                  | `"exact"`                                                   |
| `get_*` by real ID (deleted)                 | `readSemantics`                                | Returns MCP `isError: true` (`not_found`) with 0 upstream calls.                                                                                                                                 | `"exact"`                                                   |
| `get_*` by real ID (updated)                 | `readSemantics`                                | Reads pinned snapshot via `SnapshotReadCache` and merges `snapshot (+) overlay patch` at root or `itemPointer`.                                                                                  | `"exact"`                                                   |
| `get_*` by real ID (untouched)               | `readSemantics`                                | Returns pinned snapshot verbatim (preserving upstream `isError: true` if not found).                                                                                                             | `"exact"`                                                   |
| `list_*` (modeled filters)                   | `listSemantics` with `filterArgs`              | Computes `(snapshot - deletes, with updates merged) U matching inserts` at `itemsPointer` using `idPointer` and declared `filterArgs` (including `$ref` filter values without calling upstream). | `"exact"`                                                   |
| `list_*` (no `filterArgs` or unmodeled args) | `listSemantics`                                | Applies deletes and merges updates onto returned real items; avoids inventing matches for unknown filter/pagination args.                                                                        | `"partial"`                                                 |
| Unannotated `read` tool                      | None (`readSemantics`/`listSemantics` omitted) | Returns pinned snapshot; warns `"partial"` whenever the branch overlay has active mutations.                                                                                                     | `"exact"` (empty overlay) / `"partial"` (non-empty overlay) |

## 3. Pre-Flight Checks, DAG Compilation, and Plan Diff Guarantees (F8-F9)

1. **Auditable Pre-Flight Enforcement (`PreFlightRunner`):**
   - Declarative `preFlightRead` predicates execute over `RyowReader` before recording shadow writes. Failed checks persist `status: "rejected"` ledger entries (`BW_PREFLIGHT_FAILED`) without mutating overlays and appear in `PlanDiff.rejectedEntries`.
2. **Safe Write Collapsing & Terminal Irreversibility (`@branchwire/planner`):**
   - `collapseCandidateSteps` only folds `create + update` when both tools share the same server, both declare `mergeable: true`, merged args pass `ToolInputValidator`, and no causality inversion or cycle is created.
   - `buildAndOrderPlanDag` rejects cycles (`BW_PLAN_CYCLE`), unresolved `$ref`s (`BW_PLAN_UNRESOLVED_REF`), and any irreversible step preceding a dependent compensatable/branch-native step (`BW_IRREVERSIBLE_NOT_TERMINAL`).
   - `PlanDiff` tracks `branchNativeCount` / `branchNativeStepIds` separately from compensatable steps and tracks `unquantifiedMonetarySteps` whenever a tool declaring `monetary` lacks a numeric runtime amount.
3. **Immutable Audit Trail in SQLite:**
   - Triggers prevent in-place `UPDATE` or direct `DELETE` on `decisions`, `plans`, `plan_steps`, and sealed `ledger_entries` while permitting expired-branch cleanup via `BranchService.collectGarbage()`.

## 4. Policy Engine, Human Lock, and Gateway Security Guarantees (F7, F10, F16)

1. **Fail-Closed Policy Defaults & Hard Rule Veto:**
   - `PolicyEngine` and `createGatewayApp` default to `requireHumanFor(["write_irreversible"])`, `maxMonetaryImpact({ perCurrency: {}, rejectUnconfiguredCurrency: true })`, and `maxSteps(50)`.
   - Deterministic rule `"veto"` outcomes cannot be overridden by any `DecisionModel` or `/plans/:id/approve`.
2. **Human Decision Lock & Best-of-N Deferred Discard:**
   - Human decisions (`source: "human"`) lock the plan against automated re-evaluation (`409 BW_POLICY_DECISION_LOCKED`) while permitting explicit human reversal (`approvePlan` / `rejectPlan`).
   - Best-of-N `selectBest` never discards losing sealed branches when the winning verdict is `"needs_human"`; losing branches stay sealed until human approval.
3. **Hash-Bound, Expiring Approval Tokens:**
   - Approval tokens bind `(decisionId, planId, planHash, actor, issuedAt, expiresAt)` with HMAC-SHA256 and a default 15-minute TTL.
4. **Least-Privilege Gateway, SSRF, and PII Controls:**
   - Agent API keys default to minimal scopes without `plans:approve`, `branches:commit`, or `mcp:passthrough`; `actor` is derived exclusively from the verified API key, and `requireDistinctApprover` blocks branch creators from self-approving.
   - `passthrough` mode is disabled by default (`allowPassthrough: false`), write passthrough requires `allowPassthroughWrites: true`, and disabled-auth servers bind strictly to loopback addresses.
   - `UpstreamClient` enforces fail-closed SSRF and DNS rebinding protections (`BW_GATEWAY_SSRF_BLOCKED`).
   - `sanitizePlanDiffForJudge` (`redactPii: true`), `pino` log redaction, and `sanitizePublicErrorMessage` scrub credentials and PII before reaching Decision Models, logs, or external clients.

## 5. Durable Saga Commit and Crash Recovery Guarantees (F11)

1. **Double-Gate Commit Authorization & Zero-Write Drift Abortion:**
   - `SagaExecutor.commitBranch` enforces both HMAC-SHA256 `approvalToken` verification (`requireToken: true`, `planHash`-bound) and live `policyRuleEvaluator` TOCTOU re-checks before executing upstream mutations.
   - Live external `preFlightRead` assertions run directly against live upstreams (bypassing `SnapshotReadCache`) prior to lock acquisition; drift fails with `409 BW_DRIFT_DETECTED`, keeping the branch `"sealed"` with zero upstream writes.
2. **Single-Active Commit Mutual Exclusion:**
   - SQLite partial unique index `idx_saga_runs_active_or_committed_plan` guarantees at most one `running`, `compensating`, or `committed` `SagaRun` per `plan_id`.
3. **Full WAL Durability & Reverse Compensation:**
   - Forward steps persist `started` and `succeeded`/`failed` (with `result_json`) under `PRAGMA synchronous = FULL` before advancing.
   - Any forward failure halts execution prior to trailing irreversible steps and compensates prior succeeded writes in strict reverse order using deterministic SHA-256 keys (`planHash:stepId` forward, `planHash:stepId:compensate` compensation).
4. **Safe Crash Recovery (`recoverActiveRuns`):**
   - Interrupted `header`, `arg`, and `dedupe_read` steps recover idempotently without duplicating writes or charges.
   - Ambiguous crashes on `idempotency: "none"` steps or indeterminate `dedupe_read` probes fail safe into `run.status = "stuck"` (`branch.status = "failed"`) without blind retries.

## 6. `BRANCH_NATIVE` SQLite, Neon, and Pilot SaaS Adapters (F12-F14)

1. **Isolated SQLite Branch Execution & Native RYOW:**
   - `SqliteBranchAdapter` provisions per-branch copies inside `branchDir` using `node:sqlite` online `backup()`, rejects path traversal (`BW_SQLITE_INVALID_BRANCH_ID`), enforces `PRAGMA query_only = ON` + `setAuthorizer` on reads, verifies baseline drift (`409 BW_DRIFT_DETECTED`), replays writes inside `BEGIN IMMEDIATE` (`PRAGMA synchronous = FULL`), and restores pre-commit undo snapshots on Saga rollback with zero orphan files.
2. **Fail-Closed Neon, Stripe Test Mode, HubSpot Dev, and Magento Dev Guards:**
   - `NeonBranchAdapter` defaults to `enabled: false` (`403 BW_NEON_DISABLED`) with strict TTL expiration and Postgres URI redaction.
   - `@branchwire/adapter-stripe` rejects live keys (`sk_live_`, `rk_live_`), uses native `Idempotency-Key`, and classifies instant refunds honestly as `write_irreversible` (or `write_compensatable` only when pending cancelation is supported).
   - `@branchwire/adapter-hubspot` enforces developer-test portal checks (`BW_HUBSPOT_PRODUCTION_FORBIDDEN`), token-bucket rate limiting, and exact prior-field restoration via `capturePrevious: true`.
   - `@branchwire/adapter-magento` enforces local/dev host validation (`BW_MAGENTO_PRODUCTION_FORBIDDEN`) and order cancelability pre-flight checks.

## 7. Inspector UI, Agent Harness, and Reproducible Benchmark (F15-F16)

1. **Inspector UI & Agent Harness:**
   - Inspector UI (`apps/inspector`) never receives or persists `GEMINI_API_KEY` or upstream secrets, binds approvals to `expectedPlanHash`, caps SSE streams (`DEFAULT_MAX_SSE_CONNECTIONS = 32`), and gates `POST /demo/simulate-step3-failure` behind explicit `demoMode: true` (`403 BW_DEMO_MODE_DISABLED`).
   - Agent Harness (`apps/agent-harness`) enforces `maxSteps` and `maxTokens` budgets per branch and honors Gemini `RetryInfo` / HTTP 429 backoff.
2. **Benchmark Verification (`pnpm bench`):**
   - Verified across 1,000 randomized fault-injection Saga runs (`seed = 20261124`) with 0 unknown states, 0 orphaned inventory reservations, 0 exploration side effects, sub-10 ms cached read p95, and sub-20 ms passthrough overhead p95 (exact measurements in `bench/results/latest.md`).

## 8. Multi-Tenant, PostgreSQL RLS & Encrypted Dynamic Upstream Guarantees (F17-F19)

1. **Server-Derived `tenantId` & Non-Disclosure (Rule MT1):**
   - `tenantId` is resolved strictly from authenticated server credentials (`AuthenticatedClient.tenantId`, defaulting to `"tenant_default"` only for single-tenant configs without custom tenant IDs); client-supplied tenant headers, query params, or JSON fields are never trusted.
   - Cross-tenant lookups on branches, plans, decisions, Saga runs, SSE streams, configured upstreams (`/v1/upstreams/:serverId`), and MCP `x-branchwire-branch` headers return `404` (`BW_BRANCH_NOT_FOUND` / `BW_POLICY_PLAN_NOT_FOUND` / `BW_GATEWAY_SERVER_NOT_FOUND`, or JSON-RPC `-32001`), never `403`, preventing tenant enumeration.
2. **Database, RLS, ApprovalToken & SSE Partitioning:**
   - SQLite migrations `0007_multi_tenant.sql` and `0008_tenant_upstreams_and_control_plane.sql` index all tenant-owned and control-plane tables by `(tenant_id, ...)` and enforce parent/child `tenant_id` equality and immutability triggers while preserving append-only audit guarantees from `0004`/`0006`.
   - PostgreSQL driver `@branchwire/storage-postgres` (`0001_initial.sql` and `0002_tenant_upstreams_and_control_plane.sql`, `ADR-0020`) enables both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on all domain and control-plane tables bound via transaction-local `set_config('app.current_tenant_id', $1, true)`, failing closed with zero visible rows when unset and zero pool connection leakage.
   - `ApprovalToken` claims bind `tenantId`, preventing cross-tenant replay even when tokens share the same HMAC signing key.
   - `SagaEventBroker` keys SSE subscribers by `(tenantId, branchId)` so live commit events never cross tenant boundaries.
3. **Distributed Lease-Based Saga Locks, Fencing & Periodic Recovery:**
   - Both `SqliteStorageDriver` and `PostgresStorageDriver` enforce atomic lease ownership (`saga_locks`) via `acquireLock`, `renewLock`, and `releaseLock`. Competing replicas abort concurrently with `BW_SAGA_CONFLICT` (`409`).
   - `SagaExecutor` enforces strict lock fencing on every WAL write (`appendWalEvent`) and compensation transition (`running -> compensating`): if `renewLock` returns `false` because a lease expired and another replica reclaimed ownership, the displaced replica rolls back its SQL transaction and aborts cleanly with `BW_SAGA_CONFLICT` without invoking upstream steps or marking the Saga `failed`.
   - `startGatewayServer` runs a non-reentrant periodic recovery loop (`BRANCHWIRE_SAGA_RECOVERY_INTERVAL_MS`, default `15_000` ms) so live replicas automatically reclaim and drive orphaned Sagas after a peer crash without requiring pod restarts.
   - `PostgresNotifyClusterBus` schedules automatic exponential-backoff reconnection if initial `LISTEN` startup fails (`503 BW_GATEWAY_NOT_READY` on `/readyz` with `clusterBus: false` until PostgreSQL recovers and `LISTEN` becomes `200 OK`).
4. **Encrypted Per-Tenant Dynamic Upstreams & Isolated Runtime Bundles (F19):**
   - Dynamic upstream headers persisted via `POST/PATCH /v1/upstreams` are encrypted at rest with AES-256-GCM (`12`-byte random IV, AAD bound to `${tenantId}:${serverId}:v${keyVersion}`), support versioned keyring rotation (`BRANCHWIRE_ENCRYPTION_KEY`, `BRANCHWIRE_ENCRYPTION_KEYS_JSON`), validate URLs + resolved DNS IPs outside DB transactions, and never expose plaintext secrets in HTTP responses or `pino` logs.
   - `TenantUpstreamRegistry` caches per-tenant `UpstreamClient`, `Pool`, `CircuitBreaker`, `CatalogSyncService`, and `ManifestRegistry` instances inside a bounded LRU cache with immediate invalidation on mutation/deletion, guaranteeing that schemas, credentials, and tripped circuit breakers of Tenant B never impact Tenant A.
5. **Self-Service Control Plane, Dynamic API Keys, Tier Quotas & Isolated Sandbox (F20):**
   - `POST /v1/tenants/signup` defaults to `"disabled"` in production (`NODE_ENV=production` and `BRANCHWIRE_DEMO_MODE=0`), enforces configurable per-replica IP rate limiting (ignoring `X-Forwarded-For` / `X-Real-IP` unless `BRANCHWIRE_TRUST_PROXY=1`) and optional secret/HMAC verification (`BRANCHWIRE_SIGNUP_MODE`), always assigns `tier = "free"` server-side, stores only `scrypt` key hashes (`key_prefix` indexed for O(1) lookup), returns plaintext keys once, and auto-provisions isolated sandbox upstreams (`payments`, `inventory`, `crm`) authenticated with HMAC-SHA256 `X-BranchWire-Sandbox-Tenant` headers.
   - `POST /v1/keys` prevents scope escalation above the caller's scopes; `DELETE /v1/keys/:id` returns `404` across tenants (Rule MT1) and purges the 30s auth verification cache immediately (locally and across replicas via `GatewayClusterBus`).
   - Tier quotas (`maxBranchesPerDay` via O(1) `tenant_daily_usage` counters, `maxUpstreams`, `maxShadowEntriesPerBranch`, `maxConcurrentSagas`) are enforced globally via storage transactions and return HTTP `429` (`BW_TENANT_QUOTA_EXCEEDED`). `TenantRateLimiter` and `IpRateLimiter` enforce token-bucket / fixed-window rate limits **per replica** in process memory (`effectiveGlobalRate <= replicas * rateLimitPerSec`) with `429 BW_RATE_LIMITED` and `Retry-After`; deploy an edge WAF or API Gateway when strict global rate limits across large replica counts are required.
6. **Ephemeral / Zero-Retention Branching via Fail-Closed Crypto-Shredding (`ZdrReceipt`, F21 + F23 + F28, `ADR-0022`, `ADR-0024`, `ADR-0028`):**
   - On `retentionMode: "ephemeral"` branches (or tenants with `zdrPolicy.enabled === true`, which force `"ephemeral"` and bound TTL fail-closed), `EphemeralStorageDriver` and `BranchDekManager` generate a unique per-branch 256-bit DEK (`413 BW_ZDR_MEMORY_LIMIT_EXCEEDED` on tenant/global quota exhaustion) and encrypt all sensitive branch payloads (`branches.metadata_json`, `read_snapshots`, `ledger_entries`, `overlay_entities`, `plans`, `plan_steps`, `decisions`, `saga_runs.report_json`, `saga_step_events`) via `AES-256-GCM` with `AAD = ${tenantId}:${branchId}:${tableName}:${recordId}` before writing encrypted envelopes to SQLite/PostgreSQL.
   - All ephemeral storage proxies (`ephemeral-tx-proxies.ts`) and codecs (`ephemeral-codecs.ts`) enforce **fail-closed** access: if `branch.retentionMode === "ephemeral"` and no valid DEK is available, reads and writes abort immediately with `410 BW_ZDR_KEY_DESTROYED` and never fall back to plaintext storage.
   - Multi-replica DEK continuity uses the pluggable `EphemeralDekStore` port: `InMemoryDekStore` (default for single-node SQLite) keeps keys strictly in process RAM, while `PostgresWrappedDekStore` (`0008_ephemeral_branch_deks.sql`, `ephemeral_branch_deks` with `FORCE ROW LEVEL SECURITY`) stores DEKs wrapped with `AES-256-GCM` under the cluster KEK (`BRANCHWIRE_ZDR_DEK_KEK` / `encryptionKeyring`, `AAD = dek:${tenantId}:${branchId}:${dekKeyId}`) so any healthy replica can drive RYOW reads or Saga recovery without shared JS memory.
   - Because encrypted WAL state is durable while active, in-flight Sagas compensate deterministically across replicas without ever writing plaintext PII or payload fragments to disk.
   - Upon `discard`, terminal Saga completion (`committed` / `compensated`), or TTL expiration (`expired`), a `durability: "full"` transaction deletes all ciphertext payload rows across snapshot/ledger/overlay/plan_step/saga_event tables plus any wrapped DEK row in `ephemeral_branch_deks`, scrubs `saga_runs.report_json = NULL` and `branches.metadata_json = '{}'` (`0011` / `0006` triggers preserve strict immutability for `"standard"` branches), persists an immutable `ZdrReceiptRecord` signed with `Ed25519` (`ZdrReceiptSigner`), emits `X-BranchWire-Retention: ephemeral; purged=true`, zeroes the 32-byte DEK `Buffer` (`Buffer.fill(0)`), and publishes `dek_shredded` on `GatewayClusterBus` so all peer replicas immediately zero and evict their cached DEK buffers. Subsequent decryption attempts fail closed with `410 BW_ZDR_KEY_DESTROYED`.
   - Public `GET /.well-known/branchwire-zdr-keys.json` publishes active/historical `Ed25519` verification keys so external auditors can call offline `verifyZdrReceipt(receipt, keySet)` in `@branchwire/sdk`. (Honest trade-offs per `ADR-0024` / `ADR-0028`: V8 managed heap strings created during active requests follow standard JS GC semantics; and `PostgresWrappedDekStore` retains wrapped DEK ciphertexts in PostgreSQL WAL/PITR history until cluster KEK rotation unless an unpersisted volatile store such as Redis/Valkey without RDB/AOF is plugged into `EphemeralDekStore`.)
   - `DecisionService` fails closed with `412 BW_POLICY_ZDR_VIOLATION` or `412 BW_POLICY_REGION_VIOLATION` before invoking any `DecisionModel` lacking `zdrCompliant: true` or outside `allowedModelRegions`, while gateway Pino logs, OpenTelemetry spans, SSE streams, and error responses suppress payloads and raw exception messages on ephemeral requests (verified in CI via `pnpm check:zdr`).

## 9. Explicit Known Limits (v0.2.0)

1. **Unmodeled Filters, Full-Text Search, Sorting, and Pagination (`ryow: "partial"`):**
   - `RyowReader` surfaces `"partial"` with `unmodeledFilterArgs` and `unappliedOverlayInserts` whenever predicates outside `filterArgs` are present.
2. **Updates Promoting a Real Entity Into an Upstream-Filtered Snapshot:**
   - Flags `_branchwire.ryow: "partial"` when unreturned prior fields make filter membership undecidable locally.
3. **Computed Fields, Aggregations, and Cross-Entity Joins:**
   - Server-computed aggregates and joins are not recomputed unless explicitly modeled via `projection.template`.
4. **Side-Effecting `action` Tools:**
   - Record entries in `ledger_entries` without creating `overlay_entities` rows.
5. **External Upstream Drift During Branch Exploration:**
   - Caught at commit time via live pre-flight revalidation (`F11`) rather than invalidating pinned branch reads mid-exploration.
6. **Stuck Ephemeral Sagas & Volatile Single-Node DEK Boundaries:**
   - Multi-replica deployments backed by `PostgresWrappedDekStore` retain AES-256-GCM encrypted WAL and wrapped DEKs while active, enabling Saga recovery across restarts and peer replicas until terminal purge. Single-node `InMemoryDekStore` deployments do not persist volatile DEKs across process restarts (`410 BW_ZDR_KEY_DESTROYED`); a Saga ending in `stuck` retains its encrypted audit trail until `discard` or bounded TTL expiration triggers crypto-shredding, ciphertext purge, and `ZdrReceipt` signing.
7. **Per-Replica In-Memory Rate Limiting:**
   - `TenantRateLimiter` and `IpRateLimiter` enforce token-bucket and fixed-window quotas independently in each Gateway replica's memory (`effectiveGlobalRate <= replicas * rateLimitPerSec`). Deploy an edge WAF or API Gateway for strict cluster-wide rate limits across large replica fleets.
