# BranchWire `BRANCH_NATIVE` Specification (SQLite and Optional Neon)

- **Packages:** `@branchwire/adapter-sqlite-branch`, `@branchwire/adapter-neon-branch`
- **Status:** Accepted (`F12`)

## 1. Overview

Tools declaring `"effect": "branch_native"` delegate speculative execution and commit materialization to backend-native branching adapters instead of synthetic `ShadowLedger` entity projections:

- **SQLite (`backend: "sqlite"`):** Local isolated copies provisioned via `node:sqlite` online `backup()`, queried with native SQL RYOW, diffed at table/row granularity in `PlanDiff`, and replayed transactionally on commit with pre-commit undo-snapshot rollback.
- **Neon Postgres (`backend: "neon"`):** Optional cloud Postgres branching behind a fail-closed feature flag (`enabled: true`), enforcing strict TTL bounds, idempotent cleanup, and credential redaction.

## 2. SQLite Branch Adapter (`SqliteBranchAdapter`)

### 2.1 Exposed MCP Tools

| Tool           | `branchNative.readonly` | Idempotency Strategy       | Behavior                                                                               |
| -------------- | ----------------------- | -------------------------- | -------------------------------------------------------------------------------------- |
| `sqlite_query` | `true`                  | none (read-only)           | Executes `SELECT` on branch SQLite copy with `PRAGMA query_only = ON` + RO authorizer. |
| `sqlite_exec`  | `false`                 | `arg` (`/idempotency_key`) | Executes authorized DML/DDL on branch SQLite copy and records `ledger_entries` step.   |

### 2.2 Path Safety and Lifecycle Cleanup

1. `validateSafeBranchId(branchId)` rejects empty strings, `..`, `/`, `\`, null bytes, and unexpected characters (`BW_SQLITE_INVALID_BRANCH_ID`).
2. Branch artifacts (`<slug>.sqlite`, `<slug>.base.sqlite`, `<slug>.meta.json`) are resolved inside `branchDir` with prefix containment verification.
3. Artifacts (including `-wal`, `-shm`, and `-journal` sidecars) are removed automatically on `DELETE /branches/:id` (`discard`), terminal Saga completion (`committed` or `failed`), and `BranchService.collectGarbage()`.

### 2.3 Bounded Table/Row Diffs

`computeSqliteTableDiffs` compares `<slug>.base.sqlite` against `<slug>.sqlite` excluding `sqlite_%` and `_branchwire_%` tables:

- Rows are matched by `PRIMARY KEY` columns (or `_rowid_`, or canonical JSON for keyless `WITHOUT ROWID` fallback) in deterministic sorted order.
- Diffs are bounded by `maxDiffRowsPerTable` (default `200`) and `maxDiffBytes` (default `512 KiB`). Exceeding either bound sets `truncated: true` and `omittedRowCount` while keeping exact `insertedCount`, `updatedCount`, and `deletedCount`.

### 2.4 Commit Drift, Replay Idempotency, and Saga Compensation

1. **Pre-lock drift check:** `SagaExecutor` runs `checkCommitDrift(branchId)` before acquiring the commit lock; external modifications to `mainDbPath` abort with `409 BW_DRIFT_DETECTED` while leaving the branch `"sealed"`.
2. **In-transaction replay:** `commitStep` opens `mainDbPath` with `PRAGMA synchronous = FULL`, checks `_branchwire_commits` for `idempotencyKey` (returning stored output on crash-recovery retry without re-executing SQL), re-verifies the expected state hash, captures `captureDbUndoSnapshot` (`maxUndoBytes` default `16 MiB`), executes the SQL with the mutation authorizer, and commits atomically.
3. **Reverse compensation:** In mixed plans (`branch_native` + `write_compensatable`), if a later step fails, `compensateStep` verifies `mainDbPath` has not been externally modified since the step (`BW_SQLITE_COMPENSATION_CONFLICT`), restores the exact pre-commit schema and rows under `PRAGMA defer_foreign_keys = ON`, and marks `compensated = 1` idempotently.

## 3. Optional Neon Adapter (`NeonBranchAdapter`)

1. **Fail-Closed Default:** `enabled` defaults to `false`; any operation while disabled throws `BW_NEON_DISABLED` (`403` HTTP / `-32003` JSON-RPC).
2. **Strict TTL Enforcement:** `defaultTtlMs` (`15m` default) and requested `ttlMs` must be positive and `<= maxTtlMs` (`1h` default). `collectExpired(nowMs)` deletes expired branches deterministically using injected `Clock`.
3. **Idempotent Cleanup & Secret Redaction:** `deleteBranch` treats HTTP `404` as already deleted. `redactPostgresUri` and `redactNeonSecrets` scrub passwords, `napi_*` keys, and Bearer tokens before returning responses, throwing errors, or writing logs.
