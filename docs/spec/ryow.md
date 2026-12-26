# Read-Your-Own-Writes (RYOW) Specification

`RyowReader` (`@branchwire/core`) composes pinned upstream reads from `SnapshotReadCache` with uncommitted per-branch mutations recorded in `overlay_entities` (`ShadowLedger`). It preserves zero upstream write calls in `shadow` mode and prevents symbolic references (`$ref:...`) from ever reaching upstream MCP servers.

## 1. Resolution Modes

`RyowReader.read` inspects the resolved `BranchWireManifestV1` (only tools with `effect: "read"` are permitted; write or fail-closed blocked tools are rejected before any upstream call):

1. **Single-Entity Reads (`readSemantics`):**
   - Extracts the target identifier from `args` at `readSemantics.targetArgPointer` (RFC 6901).
   - **Symbolic `$ref` target:** Validates syntax and `entityType` (`parseSymbolicRef`), verifies branch readability (`open` or `sealed`, unexpired), and resolves 100% from `OverlayStore` with `0` upstream calls. Missing or cross-branch `$ref` throws `BW_INVALID_REF`; an overlay tombstone (`op === "delete"`) returns MCP `isError: true` (`not_found`).
   - **Real ID target:** If `OverlayStore` holds `op === "delete"`, returns MCP `isError: true` (`not_found`) with `0` upstream calls. Otherwise reads via `SnapshotReadCache.read`, unwraps the MCP payload, and merges any `overlay.projection` (`snapshot (+) patch`) at root or `readSemantics.itemPointer`.
2. **Collection Reads (`listSemantics`):**
   - Validates active arguments against `listSemantics.filterArgs`.
   - If a declared filter argument contains a `$ref`, validates the `$ref` in `OverlayStore` and evaluates the collection locally against `overlay_entities` without forwarding `$ref` to upstream.
   - Otherwise fetches `realItems` via `SnapshotReadCache.read` at `listSemantics.itemsPointer`, excludes items whose `listSemantics.idPointer` matches a branch `delete`, merges matching `update` patches onto `realItems` (re-evaluating declared `filterArgs` so items mutated out of a filter are excluded), and appends matching `insert` projections when all active query arguments are modeled in `filterArgs`.
3. **Unannotated Reads (`readSemantics` and `listSemantics` omitted):**
   - Rejects any `$ref` in `args` with `BW_INVALID_REF`.
   - Reads via `SnapshotReadCache.read`; emits `_branchwire.ryow: "exact"` when the branch overlay is empty and `"partial"` whenever the branch has active overlay mutations.

## 2. MCP Payload Normalization & Metadata

`RyowReader` supports three upstream payload shapes without losing envelope structure:

- MCP `CallToolResult` with `structuredContent` (including `isError: true`).
- Legacy MCP `CallToolResult` with JSON serialized in `content[].text`.
- Direct JSON objects returned by in-process fetchers.

Every successful or overlay-synthesized response includes `_branchwire` metadata inside `structuredContent`:

```json
{
  "ryow": "exact",
  "source": "snapshot_merged",
  "branchId": "b_main",
  "entityType": "contact",
  "entityKey": null,
  "ref": null,
  "hit": false,
  "capturedAt": 1700000000000,
  "overlayApplied": true,
  "insertedCount": 1,
  "updatedCount": 1,
  "deletedCount": 1
}
```

For the full contract of guarantees and explicit limits (`ryow: "partial"`), see [guarantees.md](../guarantees.md).
