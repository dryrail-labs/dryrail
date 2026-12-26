# Shadow Ledger, Symbolic References, and Overlay Specification

`ShadowLedger`, `SymbolicIdAllocator`, and `ToolInputValidator` (`@branchwire/core`) intercept write tool calls in `shadow` mode, validate schemas and references, persist deterministic ledger entries, project entity state into the branch overlay, and return synthetic MCP responses with **zero upstream write calls**.

## 1. Symbolic References (`$ref:<branchId>:<entityType>:<n>`)

- `SymbolicIdAllocator` allocates deterministic, monotonic identifiers scoped by `(branchId, entityType)` starting at `1`.
- Inside `ShadowLedger.append`, counters are seeded via `LedgerStore.getMaxSeq` and `LedgerStore.getMaxSymbolicOrdinal` inside the transaction (`O(1)` aggregate queries, avoiding full-ledger scans) so IDs remain monotonic across restarts. `SymbolicIdAllocator.seedFromLedger` remains available for tests and offline verification.
- `extractSymbolicRefs` recursively scans tool arguments (exact values and embedded `$ref:` tokens) and `parseSymbolicRef` enforces syntax before storage access.
- Every referenced `$ref` must exist in the target branch's active overlay (`op !== "delete"`). Inherited `$ref` values copied from an ancestor during `fork()` retain their original `<creatorBranchId>` and are valid in the child branch; `$ref` values not present in the branch's active overlay (e.g., from sibling/unrelated branches or deleted entities) are rejected with `BW_INVALID_REF`.

## 2. Argument Validation (`ToolInputValidator`)

- Validates `args` against the tool's MCP `inputSchema` using **Ajv 8** + **`ajv-formats`** (supporting both JSON Schema Draft-07 and Draft 2020-12 with standard format validation such as `email`, `date-time`, and `uri`) with bounded compiled-validator caching. Unknown third-party `format` values are ignored (`strict: false`) so vendor schemas do not fail unexpectedly.
- Rejects circular references, non-plain objects, and prototype-chain keys (`__proto__`, `constructor`, `prototype`) with `BW_TOOL_ARGS_INVALID`.
- Materializes schema `default` values onto a cloned copy for template projection while keeping `LedgerEntryRecord.args` faithful to the caller's payload.

## 3. Overlay Projections & Synthetic MCP Responses

| Operation | Overlay Key                                | Resulting `OverlayOp`                                          | Notes                                                                                                                 |
| --------- | ------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `insert`  | `$ref:<branchId>:<entityType>:<n>`         | `insert`                                                       | Evaluates `projection.template` with `{ args, symbolicId, previous }`.                                                |
| `update`  | Real ID or `$ref` (via `targetArgPointer`) | `insert` (if updating shadow insert) or `update` (real entity) | Merges evaluated projection or defined argument fields over existing overlay/`previous`.                              |
| `delete`  | Real ID or `$ref` (via `targetArgPointer`) | `delete`                                                       | Writes tombstone projection; subsequent updates/deletes raise `BW_OVERLAY_CONFLICT` (or `BW_INVALID_REF` for `$ref`). |
| `action`  | _(none)_                                   | _(none)_                                                       | Appends to `ledger_entries` and returns synthetic confirmation without overlay row.                                   |

Synthetic MCP responses mirror `@modelcontextprotocol/server` `structuredContent` + JSON `content` with `_branchwire: { shadow: true, branchId, seq, effect, operation, ref, entityType, entityKey }`.
