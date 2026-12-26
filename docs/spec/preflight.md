# Pre-Flight Read Checks Specification (`@branchwire/core`)

## Purpose

In shadow mode, declarative `preFlightRead` manifests anchor simulated writes (`write_compensatable` and `write_irreversible`) against real upstream snapshots and local branch overlays before accepting mutations into `ShadowLedger`.

## Execution Pipeline (`PreFlightRunner.executeShadowWrite`)

1. **Structural and branch guards (no upstream I/O)**:
   - Verify non-empty `branchId`, `server`, `tool`.
   - Resolve allowed shadow write classification (`ManifestRegistry` or explicit classification).
   - Validate arguments and normalize defaults via Ajv (`ToolInputValidator`).
   - Inside a storage transaction (`requireOpenUnexpiredBranch`), reject missing, expired, or non-open branches, deleted or nonexistent `$ref` dependencies (`BW_INVALID_REF`), and update/delete operations targeting tombstones (`BW_OVERLAY_CONFLICT`).
2. **Direct shadow write when `preFlightRead` is omitted**:
   - Delegates directly to `ShadowLedger.append` with `preflight: null`.
3. **Pre-flight read evaluation**:
   - Resolves `preFlightRead.tool` classification and asserts `effectiveEffect === "read"` (and not shadow-blocked).
   - Evaluates `preFlightRead.args` against `{ args: argsWithDefaults }` using `missingStrategy: "error"`.
   - Executes `RyowReader.read(...)`, which reads local branch overlay entities first when `$ref` arguments or shadow-created/updated entities are targeted, and otherwise resolves through `SnapshotReadCache`.
   - Evaluates `preFlightRead.assert` rules via `evaluatePreFlightAssertions(...)`:
     - `exists`: true when the RFC 6901 JSON Pointer resolves to a defined non-`null` value (`false` asserts missing or `null`).
     - `equals`: canonical JSON equality (`canonicalizeJson`) between resolved pointer value and expected value.
     - `in`: canonical JSON membership check against candidate array.
     - `gte`: finite numeric `>=` threshold check.
     - `lte`: finite numeric `<=` threshold check.
     - When `readResult.isError === true`, assertions fail automatically with `readError: true`.
4. **Outcome persistence**:
   - **Pass**: captures `previous` snapshot when `capturePrevious === true` and appends a `status: "recorded"` ledger entry with serialized `PreFlightEvidence` in `LedgerEntryRecord.preflight` alongside overlay updates.
   - **Fail**: records a `status: "rejected"` ledger entry (`symbolicId: null`, zero overlay mutations) via `ShadowLedger.recordRejected`, and returns a synthetic MCP tool error response (`isError: true`, `_branchwire.rejected: true`, `error.code: "BW_PREFLIGHT_FAILED"`, per-assertion evidence) so callers and agents can inspect and repair their plan.

## `PreFlightEvidence` Shape

```json
{
  "status": "passed",
  "tool": "get_order",
  "args": { "id": "ord_refundable_1" },
  "ryow": "exact",
  "source": "snapshot",
  "hit": false,
  "capturedAt": 1700000000000,
  "checkedAt": 1700000000000,
  "readError": false,
  "assertions": [
    {
      "pointer": "/refundable",
      "passed": true,
      "found": true,
      "actual": true,
      "expected": { "equals": true },
      "message": "Assertion on \"/refundable\" passed."
    }
  ],
  "summary": "All 1 pre-flight assertion(s) passed."
}
```
