# Policy Engine & Decision Gate Specification (`@branchwire/policy`)

## Purpose

The `@branchwire/policy` package enforces deterministic policy rules and optional `DecisionModel` judging before any compiled plan can be materialized by the Saga executor (F11).

## Evaluation Precedence (Strict)

1. **Deterministic Hard Rules (`PolicyRule[]`)**:
   - Default rules when omitted (`createDefaultPolicyRules()`): `requireHumanFor(["write_irreversible"])`, `maxMonetaryImpact({ perCurrency: {}, rejectUnconfiguredCurrency: true })`, and `maxSteps(50)` (fail-closed by default; passing `policyRules: []` is opt-in and logged as a warning).
   - `maxMonetaryImpact(config)`: caps aggregated monetary impact per ISO currency in `PlanDiff.monetaryImpact` (with optional `defaultMax`, `perCurrency`, `rejectUnconfiguredCurrency`, `onExceed: "veto" | "require_human"`, and `onUnquantified: "veto" | "require_human"` defaulting to `"require_human"` whenever `PlanDiff.unquantifiedMonetarySteps` is non-empty).
   - `forbidDeleteOn(entityTypes)`: blocks `delete` mutations targeting protected `entityType`s (collapsed shadow `create + delete` lifecycles are absent from `PlanDiff` and pass cleanly).
   - `requireHumanFor(effects)`: escalates plans containing specified `ToolEffect`s (e.g., `write_irreversible`) to `needs_human`.
   - `maxSteps(limit)`: caps executable step count in `CompiledPlan.steps`.
   - `allowedServers(servers)`: restricts executable steps to an allowlist of upstream server IDs.
   - Any `"veto"` outcome produces an immediate `"rejected"` verdict (`modelSkippedDueToVeto: true`); the `DecisionModel` cannot override a hard rule veto.
2. **Decision Model (`DecisionModel`)**:
   - `GeminiDecisionModel` (`@google/genai`, default `gemini-3.5-flash-lite`, `temperature: 0`, structured JSON `responseMimeType: "application/json"`, `responseSchema`, `RetryInfo`/429/503 exponential backoff with jitter).
   - `StubDecisionModel`: deterministic offline judge and tie-breaking selector for unit, integration, and E2E suites.
   - Versioned judge prompts live in `packages/policy/prompts/` (`judge-evaluate.v1.md`, `judge-select.v1.md`), supporting `winnerVerdict` (`approve | needs_human | reject`) and `riskFlags`.
   - Model failures default fail-closed (`onModelError: "needs_human"`, configurable to `"reject"` or `"throw"`) and record `decision_model_error` in `riskFlags` rather than auto-approving.
   - Judge inputs pass through `sanitizePlanDiffForJudge` and `redactSecretText`: the model receives ONLY the sanitized original request (wrapped in `<untrusted_original_request>`) and the sanitized Transactional Plan Diff, never credentials or upstream secrets.
3. **Human Decision Lock, HITL, & Expiring Hash-Bound Tokens**:
   - Every persisted `DecisionRecord` records `source` (`"policy_gate" | "model" | "human" | "best_of_n"`), optional `riskFlags`, and optional `pendingDiscardBranchIds`.
   - Once a plan has a `source === "human"` decision, automated `evaluatePlan` or `selectBest` calls targeting that plan fail with `409 BW_POLICY_DECISION_LOCKED`; only explicit human `approvePlan` / `rejectPlan` calls may update the effective decision while preserving the full append-only history.
   - `POST /plans/:id/approve` requires `expectedPlanHash` in the request body; `POST /plans/:id/reject` records immutable rejection and optionally discards the branch.
   - Hard rule vetoes cannot be bypassed by `/plans/:id/approve` (`422 BW_POLICY_VETOED`).
   - Approvals mint an HMAC-SHA256 `approvalToken` bound to `(decisionId, planId, planHash, actor, issuedAt, expiresAt)` with configurable TTL (`approvalTokenTtlMs`, default 15 minutes). Outside `NODE_ENV=test`, gateway startup requires a persistent `approvalSigningSecret` unless `allowEphemeralApprovalSecret: true` is set.
   - `verifyPlanApproval` / `assertPlanApproved` accept `requireToken: true` and validate hash, signature, optional actor match, and token expiration (`token_expired`).
4. **Best-of-N Selection (`POST /decisions/select`)**:
   - Filters out candidates vetoed by hard rules first, compares remaining eligible candidates via `DecisionModel.selectBest` (or deterministic fallback), records audit `DecisionRecord`s (`source: "best_of_n"`) for all N candidates.
   - Discards losing sealed branches immediately ONLY when the winning plan achieves `"approved"`. When the winning verdict is `"needs_human"`, losing branches remain `"sealed"` with `pendingDiscardBranchIds` saved and are discarded atomically once a human approves the winning plan.
   - Complete decision history is exposed via `GET /plans/:id/decisions`.
