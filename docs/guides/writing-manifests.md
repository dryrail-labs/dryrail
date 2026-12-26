# Writing `x-branchwire` Tool Manifests (v1)

Every tool exposed through BranchWire is classified fail-closed:

- Tools **without** `x-branchwire` and with `annotations.readOnlyHint !== true` (or `destructiveHint !== false`) are treated as `write_irreversible` and **blocked in shadow mode** (`BW_TOOL_BLOCKED_SHADOW`).
- Declaring `x-branchwire` teaches BranchWire how to simulate, read-your-own-writes (RYOW), pre-flight check, collapse, and compensate a tool.

## Complete Example (`create_refund`)

```json
{
  "name": "create_refund",
  "inputSchema": {
    "type": "object",
    "properties": {
      "order_id": { "type": "string" },
      "amount": { "type": "number", "minimum": 1 },
      "currency": { "type": "string" }
    },
    "required": ["order_id", "amount", "currency"]
  },
  "annotations": { "destructiveHint": true },
  "x-branchwire": {
    "effect": "write_compensatable",
    "entityType": "refund",
    "operation": "insert",
    "idPointer": "/id",
    "projection": {
      "template": {
        "id": "{{ $symbolicId }}",
        "order_id": "{{ args.order_id }}",
        "amount": "{{ args.amount }}",
        "currency": "{{ args.currency }}",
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
      "currencyPointer": "/currency"
    },
    "idempotency": {
      "strategy": "header",
      "name": "Idempotency-Key"
    }
  }
}
```

## Key Contract Rules

1. **Effect classification:** `read`, `write_compensatable`, `write_irreversible`, or `branch_native`.
2. **Compensation pairing:** Any `write_compensatable` tool must declare `compensateWith`, referencing a different tool on the same upstream server (use a dedicated restore tool such as `hubspot_restore_contact` for reversible updates).
3. **Safe templates only:** Expressions (`{{ args.* }}`, `{{ result.* }}`, `{{ previous.* }}`, `{{ $symbolicId }}`) use RFC 6901 JSON Pointers with prototype-pollution protection and zero `eval`.
4. **Update restoration:** Set `preFlightRead.capturePrevious: true` when compensating an `update` so `SagaExecutor` restores modified fields to their exact prior values.
5. **Honest RYOW:** Annotate `readSemantics` on `get_*` tools and `listSemantics` (`itemsPointer`, `idPointer`, `filterArgs`) on `list_*` tools. Unmodeled filter arguments automatically surface `_branchwire.ryow: "partial"`.
6. **JSON Schema:** Validate custom manifests against `@branchwire/manifest/manifest-v1.schema.json` (or `@branchwire/manifest/schemas/x-branchwire.v1.json`).

## Conformance CLI

Use `@branchwire/manifest` to validate local JSON files or live Stateless Streamable HTTP MCP endpoints (`tools/list`) in CI:

```bash
npx @branchwire/manifest validate ./tools-list.json --strict
npx @branchwire/manifest validate https://mcp.example.com/mcp --strict --json
npx @branchwire/manifest schema > manifest-v1.schema.json
```

The conformance validator verifies `BranchWireManifestV1Schema`, `idPointer` syntax and `outputSchema` alignment, `{{ args.* }}` template bindings against `inputSchema.properties`, `preFlightRead`/`dedupe_read` target effects, and cycle-free `compensateWith` compensation chains.
