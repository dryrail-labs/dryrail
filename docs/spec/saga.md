# `@branchwire/saga` Specification (F11)

`@branchwire/saga` executes approved, sealed BranchWire plans against live upstream MCP servers with WAL durability, deterministic idempotency keys, live pre-flight drift detection, reverse-order compensation, and crash recovery.

## 1. Commit Lifecycle

Given `commitBranch({ branchId, approvalToken })`:

1. **Structural Validation & Branch Lock Check:**
   - Rejects blank `branchId` (`BW_SAGA_INVALID_INPUT`), missing branch (`BW_BRANCH_NOT_FOUND`), expired branch (`BW_BRANCH_EXPIRED`), non-`sealed` branch (`BW_SAGA_CONFLICT`), or missing compiled plan (`BW_SAGA_NOT_FOUND`).
   - Rejects in-memory concurrent commits on the same `planId` (`BW_SAGA_CONFLICT`).
2. **Double-Gate Verification:**
   - **Gate 1 (`approvalVerifier`):** Invoked with `{ approvalToken, requireToken: true }`. In `@branchwire/gateway`, `DecisionService.assertPlanApproved` verifies `verdict === "approved"`, exact `planHash` binding, non-expired signed HMAC-SHA256 `approvalToken`, and absence of newer superseding decisions.
   - **Gate 2 (`policyRuleEvaluator`):** Re-evaluates deterministic hard policy rules against the reconstructed `CompiledPlan` immediately before commit to prevent TOCTOU policy bypasses.
3. **Cold-Start Catalog Sync:**
   - Ensures upstream manifests for all servers referenced in `plan_steps` are loaded before pre-flight or step execution.
4. **Live External Pre-Flight Revalidation:**
   - Re-evaluates `manifest.preFlightRead` assertions directly against live upstream servers (bypassing `SnapshotReadCache`).
   - Pre-flight templates referencing an in-plan `$ref` created by an earlier step are deferred and evaluated live immediately before that dependent step executes.
   - Any external drift aborts with `BW_DRIFT_DETECTED` (`409 Conflict`), leaves `branch.status === "sealed"`, and performs zero upstream writes.
5. **Durable Commit Lock Acquisition (`durability: "full"`):**
   - Transitions `branch.status`: `sealed -> committing` and inserts `saga_runs` (`status = "running"`).
   - SQLite partial unique index `idx_saga_runs_active_or_committed_plan` rejects duplicate `running`, `compensating`, or `committed` runs for the same `plan_id` (`BW_SAGA_CONFLICT`).
6. **Sequential Topological Step Execution:**
   - Steps execute strictly ordered by `seq` (from DAG topological sort where `write_irreversible` operations remain terminal).
   - For each step:
     - Resolves symbolic `$ref:<branchId>:<entityType>:<n>` arguments using `realIdMap` accumulated from prior steps.
     - Executes deferred in-plan `$ref` `preFlightRead` assertions if configured.
     - Computes `idempotencyKey = sha256(planHash + ":" + stepId)` and injects it according to `manifest.idempotency` (`header`, `arg`, `dedupe_read`, or omitted for `none`), then validates final args against `tool.inputSchema`.
     - Appends WAL event `phase = "started"` (`synchronous = FULL`) before emitting any upstream write.
     - Invokes `branchNativeHandler` for `effect === "branch_native"` or `toolInvoker.callTool` otherwise.
     - Extracts required `realId` at `step.idPointer` when `step.symbolicId !== null` and appends `phase = "succeeded"` with `realId` and `result_json` (`synchronous = FULL`).
     - Any thrown exception, MCP `isError: true`, unresolved `$ref`, drift, or missing `realId` appends `phase = "failed"` with sanitized `SanitizedStepError` (`code`, sanitized `message`) and halts forward execution so trailing irreversible steps never execute.
7. **Reverse Compensation (`compensating` -> `compensated` | `stuck`):**
   - Transitions `saga_runs.status` to `"compensating"` (`synchronous = FULL`).
   - Iterates `succeededSteps` in reverse execution order.
   - Evaluates `step.compensateWith.args` templates against `{ args, result, previous, symbolicId }`, computes `sha256(planHash + ":" + stepId + ":compensate")`, logs `compensation_started` (`synchronous = FULL`), and retries transient failures with bounded exponential backoff + jitter.
   - Appends `compensated` on success or `compensation_failed` after retries exhaust / non-transient / uncompensatable errors.
   - Finalizes `branch.status = "committed"` (`run.status = "committed"`), or `branch.status = "failed"` (`run.status = "compensated"` when all prior writes rolled back; `run.status = "stuck"` if any compensation could not complete or crashed ambiguously).

## 2. Crash Recovery Matrix (`SagaExecutor.recoverActiveRuns()`)

On startup, `recoverActiveRuns()` queries all `saga_runs` with `status IN ('running', 'compensating')`, warms catalogs, and resumes each run cleanly from `saga_step_events`:

| Step WAL State at Crash  | Manifest `idempotency.strategy`  | Recovery Behavior                                                                                                                                                                                        |
| ------------------------ | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `succeeded`              | Any                              | Skips re-execution; restores `realIdMap` and `stepResults` from `result_json` / `real_id`.                                                                                                               |
| `failed`                 | Any                              | Marks forward failure; skips trailing forward steps and runs reverse compensation.                                                                                                                       |
| `started` only (forward) | `header` or `arg`                | Safely replays step with the exact deterministic `sha256(planHash:stepId)`.                                                                                                                              |
| `started` only (forward) | `dedupe_read`                    | Invokes `dedupe.tool`: if `matched` (with required `realId`), appends `succeeded`; if `absent`, replays forward step once; if `indeterminate`, transitions run to `"stuck"` (`BW_SAGA_CRASH_AMBIGUOUS`). |
| `started` only (forward) | `none` or omitted                | Fails safe without retry; marks step & run `"stuck"` (`BW_SAGA_CRASH_AMBIGUOUS`, `branch.status = "failed"`).                                                                                            |
| `compensation_started`   | `header` / `arg` / `dedupe_read` | Continues reverse compensation idempotently with `sha256(planHash:stepId:compensate)`.                                                                                                                   |
| `compensation_started`   | `none` or omitted                | Fails safe; appends `compensation_failed` (`BW_SAGA_CRASH_AMBIGUOUS`) and finalizes run `"stuck"`.                                                                                                       |

## 3. Gateway REST Contract

- `POST /branches/:id/commit` (scope: `branches:commit`):
  - Body: `{ approvalToken?: string }` (required fail-closed in production via Gate 1).
  - Responses:
    - `200 OK` (`x-branchwire-saga-status: committed | compensated | stuck`): `{ committed, status, run, branch, events, report }`.
    - `401` / `403`: Missing or insufficient credentials (`branches:commit` scope required).
    - `404`: Branch, compiled plan, or approval decision not found.
    - `409`: `BW_DRIFT_DETECTED` (0 writes performed), `BW_SAGA_CONFLICT` (non-sealed or duplicate commit lock), or `BW_APPROVAL_HASH_MISMATCH`.
    - `422`: `BW_APPROVAL_TOKEN_INVALID` or `BW_POLICY_VETOED`.
- `GET /branches/:id/commit` (scopes: `branches:read` or `plans:read`):
  - Returns the latest `SagaRunRecord`, ordered `SagaStepEventRecord[]`, and parsed `CommitReport` (`404 BW_SAGA_NOT_FOUND` if the branch has never been committed).
