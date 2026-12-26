# BranchWire Tool Manifest Specification (`x-branchwire` v1)

- **Schema ID:** `https://branchwire.dev/schemas/x-branchwire.v1.json`
- **Package:** `@branchwire/manifest`
- **Status:** Frozen (`v1`)

## 1. Purpose

`x-branchwire` is a declarative extension attached to MCP tool definitions (either inline by the MCP server in `tools/list` or overlaid by the operator in `branchwire.config.ts`). It defines:

1. **Effect classification:** whether a tool is `read`, `write_compensatable`, `write_irreversible`, or `branch_native`.
2. **Entity & projection semantics:** how BranchWire allocates deterministic symbolic IDs (`$ref:<branchId>:<entityType>:<n>`), extracts real IDs via RFC 6901 JSON Pointer, and projects shadow state for _Read-Your-Own-Writes_ (RYOW).
3. **Pre-flight read checks:** read-only invariants verified against upstream state before accepting a shadow write (and re-verified live before Saga commit).
4. **Saga compensation & idempotency:** inverse tool mapping (`compensateWith`) and idempotency key strategy (`header`, `arg`, `dedupe_read`, `none`).

## 2. Fail-Closed Default Policy

When a tool exposed by an upstream MCP server has **no** `x-branchwire` manifest:

| Upstream `annotations`                                                                                | Effective Effect                             | Shadow Mode Behavior                    |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------- | --------------------------------------- |
| `readOnlyHint: true` and `destructiveHint !== true`                                                   | `read` (`inferred_readonly`)                 | Allowed (cached in `SnapshotReadCache`) |
| Any other combination (`destructiveHint: true`, `undefined`, or `false` without `readOnlyHint: true`) | `write_irreversible` (`fail_closed_default`) | **Blocked** (`BW_TOOL_BLOCKED_SHADOW`)  |

## 3. Template Expressions (`{{ ... }}`)

Templates are evaluated without `eval` or JavaScript execution:

- `{{ $symbolicId }}` - the deterministic `$ref:...` allocated for the current shadow entity.
- `{{ args.<dotPath> }}` / `{{ args:/<rfc6901-pointer> }}` - reads from tool call arguments.
- `{{ result.<dotPath> }}` / `{{ result:/<rfc6901-pointer> }}` - reads from the real upstream result during Saga execution (valid only in `compensateWith.args`).
- `{{ previous.<dotPath> }}` / `{{ previous:/<rfc6901-pointer> }}` - reads from captured pre-flight state (valid in `projection.template` and `compensateWith.args`).

**Type preservation:** if a field value is strictly `"{{ expr }}"`, the resolved JSON type (number, boolean, array, object) is preserved. If surrounding text is present (`"Order {{ args.id }}"`), only primitives (`string | number | boolean`) are allowed.

**Security:** `__proto__`, `constructor`, and `prototype` are rejected in JSON Pointers, dot-paths, template keys, and input payloads.

## 4. Examples

### 4.1 Read Tool with `listSemantics`

```json
{
  "name": "list_contacts",
  "inputSchema": { "type": "object", "properties": { "email": { "type": "string" } } },
  "annotations": { "readOnlyHint": true },
  "x-branchwire": {
    "version": "v1",
    "effect": "read",
    "listSemantics": {
      "entityType": "contact",
      "itemsPointer": "/results",
      "idPointer": "/id",
      "filterArgs": {
        "email": "/email"
      }
    }
  }
}
```

### 4.2 Compensatable Write with Pre-Flight, Monetary Impact & Header Idempotency

```json
{
  "name": "create_refund",
  "inputSchema": {
    "type": "object",
    "properties": {
      "order_id": { "type": "string" },
      "amount": { "type": "number" },
      "currency": { "type": "string" }
    },
    "required": ["order_id", "amount"]
  },
  "annotations": { "destructiveHint": true },
  "x-branchwire": {
    "version": "v1",
    "effect": "write_compensatable",
    "operation": "insert",
    "entityType": "refund",
    "idPointer": "/id",
    "projection": {
      "template": {
        "id": "{{ $symbolicId }}",
        "order_id": "{{ args.order_id }}",
        "amount": "{{ args.amount }}",
        "status": "pending"
      }
    },
    "preFlightRead": {
      "tool": "get_order",
      "args": { "id": "{{ args.order_id }}" },
      "assert": [{ "pointer": "/refundable", "equals": true }]
    },
    "compensateWith": {
      "tool": "cancel_refund",
      "args": { "id": "{{ result.id }}" }
    },
    "mergeable": false,
    "monetary": {
      "amountPointer": "/amount",
      "currencyPointer": "/currency",
      "defaultCurrency": "USD",
      "source": "args",
      "unitScale": 0.01
    },
    "idempotency": {
      "strategy": "header",
      "name": "Idempotency-Key"
    }
  }
}
```

### 4.3 Terminal Irreversible Action

```json
{
  "name": "send_email",
  "inputSchema": {
    "type": "object",
    "properties": { "to": { "type": "string" } },
    "required": ["to"]
  },
  "annotations": { "destructiveHint": true },
  "x-branchwire": {
    "version": "v1",
    "effect": "write_irreversible",
    "operation": "action",
    "idempotency": { "strategy": "none" },
    "description": "External email delivery; scheduled strictly at the end of the DAG."
  }
}
```

## 5. Cross-Field & Server-Level Invariants

1. `write_compensatable` requires `compensateWith`; `write_irreversible` and `read` forbid `compensateWith`.
2. `operation: "insert"` requires `entityType` and `idPointer`; `update` and `delete` require `entityType` and `targetArgPointer`.
3. `listSemantics` and `readSemantics` are permitted only on `effect: "read"`.
4. `branchNative` is required for `effect: "branch_native"` and forbidden otherwise.
5. Within a server catalog (`ManifestRegistry.overlayServerTools`), `compensateWith.tool` must exist on the same server (and cannot be the tool itself or a `read` tool), and `preFlightRead.tool` / `idempotency.tool` (`dedupe_read`) must exist on the same server and resolve to `effect: "read"`.
