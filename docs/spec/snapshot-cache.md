# SnapshotReadCache Specification

`SnapshotReadCache` (`@branchwire/core`) provides deterministic, repeatable upstream reads per branch without coupling to HTTP or MCP transport layers.

## 1. Canonical Key Derivation (RFC 8785 JCS)

Each read request `(server, tool, args)` is keyed deterministically via **RFC 8785 (JSON Canonicalization Scheme / JCS)**:

```text
argsHash = sha256(canonicalizeJson([server, tool, args ?? {}]))
```

Key canonicalization guarantees:

- Object properties are sorted lexicographically by **UTF-16 code unit order** (RFC 8785 §3.2.3).
- Object properties whose value is `undefined` are omitted (matching JSON transport semantics); root `undefined` and `undefined` array elements are rejected with `BW_CANONICALIZATION_ERROR`.
- `-0` serializes as `"0"`; non-finite numbers (`NaN`, `Infinity`, `-Infinity`), lone UTF-16 surrogates, circular references, `bigint`, `symbol`, `function`, sparse arrays, and non-plain objects without `.toJSON()` throw `BW_CANONICALIZATION_ERROR`.
- Tuple framing `[server, tool, args]` eliminates delimiter collision between `server` and `tool` names.

## 2. Read & Inheritance Policy

- **First read on a branch (`hit: false`):** Queries the upstream fetcher outside any database write lock, normalizes the response, persists it in `SnapshotStore` with `capturedAt` from the injected `Clock`, and returns an isolated clone.
- **Subsequent reads (`hit: true`):** Served directly from the branch's snapshot store without contacting the upstream.
- **Best-of-N fork inheritance:** `BranchService.fork(parentId)` deep-copies the parent's `read_snapshots` into the child branch inside a single transaction. Sibling branches forked from the same parent observe identical pinned snapshots even if the upstream mutates between their reads, while post-fork reads remain isolated per branch.
- **Single-flight coalescing & first-writer-wins:** Concurrent misses for the same `(branchId, argsHash)` within a `SnapshotReadCache` instance coalesce onto a single upstream fetch; concurrent races across separate instances preserve the first committed snapshot (`capturedAt` and `value`).
- **Drift metadata:** Every snapshot records `capturedAt` (Unix epoch ms) so commit-time pre-flight revalidation (`@branchwire/saga`) can compare pinned snapshots against live upstream state.

## 3. Lifecycle & Resource Limits

- Unexpired `"open"` branches accept both cache hits and upstream cache misses. Unexpired `"sealed"` branches allow **cache hits** (for Plan Diff generation and read-only inspection) while rejecting new upstream cache misses with `BW_BRANCH_LOCKED` before contacting the fetcher. Terminal or committing branches reject all `SnapshotReadCache.read()` calls with `BW_BRANCH_LOCKED` (`BW_BRANCH_NOT_FOUND`, `BW_BRANCH_EXPIRED`, `BW_BRANCH_LOCKED`).
- Quota accounting uses persisted `read_snapshots.size_bytes` and `SnapshotStore.getBranchUsage` (`O(1)` aggregate), avoiding per-read re-canonicalization.
- Memory and disk exhaustion guards (configurable via `SnapshotReadCacheOptions`):
  - `maxResponseBytes` (default `1_048_576` / 1 MiB): rejects oversized responses before persistence (`BW_SNAPSHOT_SIZE_LIMIT_EXCEEDED`, `scope: "response"`).
  - `maxBranchBytes` (default `16_777_216` / 16 MiB): rejects writes that would exceed the branch's cumulative serialized byte budget (`scope: "branch"`).
  - `maxEntriesPerBranch` (default `1_000`): caps total snapshot entries per branch (`scope: "entries"`).
