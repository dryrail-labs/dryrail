# DAG Compiler and Transactional Plan Diff Specification (`@branchwire/planner`)

## Purpose

The `@branchwire/planner` package compiles a branch's shadow ledger (`recorded` mutations) and overlay projections into a deterministic, auditable execution DAG and Transactional Plan Diff (`PlanDiff`) prior to policy evaluation (F10) and durable Saga execution (F11).

## Compilation Pipeline (`compileBranchPlan`)

1. **Ledger Partitioning**:
   - Entries with `status === "recorded"` become candidate plan steps ordered by causal `seq`.
   - Entries with `status === "rejected"` (blocked during F8 pre-flight checks) are excluded from the executable DAG and preserved in `PlanDiff.rejectedEntries` for full auditability.
2. **Deterministic Write Collapsing (`collapseCandidateSteps`)**:
   - **Shadow Create + Delete Elimination**: If a shadow-created `$ref` is updated/deleted and ultimately deleted in the same branch with no remaining external `$ref` references in surviving steps, its entire lifecycle collapses to zero operations.
   - **Shadow Create + Update Fold**: If an `update` targets a shadow `$ref` with `manifest.mergeable === true`, it folds into the originating `insert` step ONLY when both steps target the same server, the creator tool also declares `manifest.mergeable === true`, there is no intervening uncollapsed mutation on the same entity, merged arguments pass `ToolInputValidator` schema validation, no dependency cycle is introduced, and no irreversible dependency is pulled into a compensatable step. Preserves `createStep.preflight` for commit-time revalidation while accumulating all `preflights` for audit.
   - **Consecutive Update Merge**: Consecutive `mergeable` `update` steps on the same server, tool, and entity (when cycle-safe and effect-safe) merge into a single update preserving the earliest `previous` state and latest `projection` / `preflight` evidence.
3. **DAG Construction (`buildAndOrderPlanDag`)**:
   - Directed edge `A -> B` if `B.args` references a `$ref` created by `A` (`BW_PLAN_UNRESOLVED_REF` if missing).
   - Directed edge `A -> B` if consecutive steps touch the same `(entityType, entityKey)` in causal ledger order.
4. **Cycle Detection & Irreversible Terminality**:
   - Cyclic graphs are rejected with `BW_PLAN_CYCLE` reporting the exact cycle chain (`details.cycle`).
   - Any edge `A -> B` where `A.effect === "write_irreversible"` and `B.effect !== "write_irreversible"` is rejected with `BW_IRREVERSIBLE_NOT_TERMINAL` instead of silently reordering unsafe operations.
5. **Topological Ordering**:
   - Priority Kahn topological sort orders all non-irreversible steps before all `write_irreversible` steps, breaking ties deterministically by causal `seq`.
6. **Transactional Plan Diff & Canonical Hash (`PlanDiff`, `computePlanHash`, `renderPlanDiffMarkdown`)**:
   - Emits resources to create/update/delete/execute, RFC 6901 leaf-level field diffs, ISO currency-aggregated monetary impact, `unquantifiedMonetarySteps` (when a tool declaring `manifest.monetary` omits a finite numeric amount), pre-flight evidence, and rejected audit entries.
   - Tracks reversibility across three disjoint sets: `compensatableStepIds`, `branchNativeStepIds` (`summary.branchNativeCount`), and `irreversibleStepIds`, yielding `"empty" | "fully_compensatable" | "fully_branch_native" | "partially_irreversible" | "fully_irreversible"`.
   - Computes canonical SHA-256 `plan.hash` over RFC 8785 JSON (`canonicalizeJson`) excluding wall-clock timestamps (`createdAt`) so identical ledger histories always produce identical hashes.
   - Renders deterministic GitHub-Flavored Markdown via `renderPlanDiffMarkdown`.

## Branch Preview and Sealing Lifecycle (`PlanService`, `GET /diff`, `POST /seal`)

- `POST /branches/:id/seal` is the canonical sealing endpoint: runs `beforeCompile` outside SQLite write transactions (`CatalogSyncService`), compiles the plan, persists `plans` and `plan_steps`, and transitions `open -> sealed` atomically (idempotent with `newlySealed: false` if already sealed).
- `GET /branches/:id/diff` is read-only by default: on `open` branches it invokes `PlanService.previewBranchDiff` (`sealed: false, newlySealed: false`) without mutating SQLite branch state; on `sealed` branches it returns the persisted plan (`sealed: true`). Passing legacy `?seal=true` requires write scopes (`branches:write` or `plans:evaluate`) and emits a `Deprecation: true` header.
- If compilation fails (`BW_PLAN_CYCLE`, `BW_IRREVERSIBLE_NOT_TERMINAL`, `BW_PLAN_UNRESOLVED_REF`), the branch stays `open` and HTTP `422` is returned.
