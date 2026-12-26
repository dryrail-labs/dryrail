import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BranchWireManifestV1Schema,
  exportManifestJsonSchema,
  MANIFEST_JSON_SCHEMA_ID,
  ManifestError,
  parseManifest,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("x-branchwire v1 schema & cross-field validation", () => {
  const validCases: ReadonlyArray<readonly [string, unknown]> = [
    ["1. minimal read", { effect: "read" }],
    [
      "2. read with listSemantics",
      {
        effect: "read",
        listSemantics: {
          entityType: "contact",
          itemsPointer: "/results",
          idPointer: "/id",
          filterArgs: { email: "/properties/email" },
        },
      },
    ],
    [
      "3. read with readSemantics",
      {
        effect: "read",
        readSemantics: {
          entityType: "order",
          targetArgPointer: "/order_id",
          itemPointer: "/data",
        },
      },
    ],
    [
      "4. write_compensatable insert with preFlight, projection, monetary, header idempotency",
      {
        version: "v1",
        effect: "write_compensatable",
        operation: "insert",
        entityType: "refund",
        idPointer: "/id",
        projection: {
          template: {
            id: "{{ $symbolicId }}",
            order_id: "{{ args.order_id }}",
            amount: "{{ args.amount }}",
            status: "pending",
          },
        },
        preFlightRead: {
          tool: "get_order",
          args: { id: "{{ args.order_id }}" },
          assert: [
            { pointer: "/refundable", equals: true },
            { pointer: "/amount", gte: 100, lte: 100000 },
          ],
        },
        compensateWith: {
          tool: "cancel_refund",
          args: { id: "{{ result.id }}" },
        },
        mergeable: false,
        monetary: {
          amountPointer: "/amount",
          currencyPointer: "/currency",
          defaultCurrency: "USD",
          source: "args",
          unitScale: 0.01,
        },
        idempotency: { strategy: "header", name: "Idempotency-Key" },
      },
    ],
    [
      "5. write_compensatable update with capturePrevious & targetArgPointer",
      {
        effect: "write_compensatable",
        operation: "update",
        entityType: "contact",
        targetArgPointer: "/id",
        mergeable: true,
        preFlightRead: {
          tool: "get_contact",
          args: { id: "{{ args.id }}" },
          assert: [{ pointer: "/id", exists: true }],
          capturePrevious: true,
        },
        projection: {
          template: {
            id: "{{ args.id }}",
            email: "{{ args.email }}",
          },
        },
        compensateWith: {
          tool: "update_contact",
          args: {
            id: "{{ args.id }}",
            email: "{{ previous.email }}",
          },
        },
      },
    ],
    [
      "6. write_compensatable delete",
      {
        effect: "write_compensatable",
        operation: "delete",
        entityType: "reservation",
        targetArgPointer: "/reservation_id",
        compensateWith: {
          tool: "restore_reservation",
          args: { id: "{{ args.reservation_id }}" },
        },
      },
    ],
    [
      "7. write_compensatable action without idPointer",
      {
        effect: "write_compensatable",
        operation: "action",
        compensateWith: {
          tool: "release_stock",
          args: { sku: "{{ args.sku }}", qty: "{{ args.qty }}" },
        },
        idempotency: { strategy: "arg", pointer: "/request_id" },
      },
    ],
    [
      "8. write_compensatable with dedupe_read idempotency",
      {
        effect: "write_compensatable",
        operation: "insert",
        entityType: "customer",
        idPointer: "/data/id",
        compensateWith: {
          tool: "delete_customer",
          args: { id: "{{ result.data.id }}" },
        },
        idempotency: {
          strategy: "dedupe_read",
          tool: "find_customer_by_email",
          args: { email: "{{ args.email }}" },
          matchPointer: "/id",
        },
      },
    ],
    [
      "9. write_irreversible terminal notification",
      {
        effect: "write_irreversible",
        operation: "action",
        idempotency: { strategy: "none" },
        description: "Sends an external customer email",
      },
    ],
    [
      "10. branch_native sqlite write",
      {
        effect: "branch_native",
        branchNative: { backend: "sqlite", readonly: false },
      },
    ],
    [
      "11. branch_native neon readonly",
      {
        effect: "branch_native",
        branchNative: { backend: "neon", readonly: true },
      },
    ],
    [
      "12. preFlight assertion with 'in' operator",
      {
        effect: "write_irreversible",
        preFlightRead: {
          tool: "get_order",
          args: { id: "{{ args.order_id }}" },
          assert: [{ pointer: "/status", in: ["paid", "partially_refunded"] }],
        },
      },
    ],
  ];

  const invalidCases: ReadonlyArray<readonly [string, unknown]> = [
    ["13. unknown property rejected (strictObject)", { effect: "read", extraField: true }],
    ["14. wrong manifest version", { version: "v2", effect: "read" }],
    ["15. invalid effect enum", { effect: "magic_cow" }],
    ["16. write_compensatable missing compensateWith", { effect: "write_compensatable" }],
    [
      "17. write_irreversible declaring compensateWith",
      {
        effect: "write_irreversible",
        compensateWith: { tool: "undo", args: {} },
      },
    ],
    [
      "18. read declaring compensateWith",
      { effect: "read", compensateWith: { tool: "undo", args: {} } },
    ],
    [
      "19. read declaring preFlightRead",
      {
        effect: "read",
        preFlightRead: {
          tool: "other",
          args: {},
          assert: [{ pointer: "/ok", exists: true }],
        },
      },
    ],
    ["20. read declaring operation", { effect: "read", operation: "insert" }],
    ["21. read declaring projection", { effect: "read", projection: { template: { id: "1" } } }],
    ["22. read declaring monetary", { effect: "read", monetary: { amountPointer: "/amount" } }],
    ["23. read declaring idempotency", { effect: "read", idempotency: { strategy: "none" } }],
    [
      "24. write declaring listSemantics",
      {
        effect: "write_irreversible",
        listSemantics: { entityType: "order", itemsPointer: "/items" },
      },
    ],
    [
      "25. write declaring readSemantics",
      {
        effect: "write_irreversible",
        readSemantics: { entityType: "order", targetArgPointer: "/id" },
      },
    ],
    ["26. branch_native missing branchNative config", { effect: "branch_native" }],
    [
      "27. read declaring branchNative config",
      { effect: "read", branchNative: { backend: "sqlite" } },
    ],
    [
      "28. insert missing idPointer",
      {
        effect: "write_compensatable",
        operation: "insert",
        entityType: "order",
        compensateWith: { tool: "cancel_order", args: {} },
      },
    ],
    [
      "29. insert missing entityType",
      {
        effect: "write_compensatable",
        operation: "insert",
        idPointer: "/id",
        compensateWith: { tool: "cancel_order", args: {} },
      },
    ],
    [
      "30. update missing targetArgPointer",
      {
        effect: "write_compensatable",
        operation: "update",
        entityType: "contact",
        compensateWith: { tool: "update_contact", args: {} },
      },
    ],
    [
      "31. delete missing entityType",
      {
        effect: "write_irreversible",
        operation: "delete",
        targetArgPointer: "/id",
      },
    ],
    ["32. idPointer without entityType", { effect: "write_irreversible", idPointer: "/id" }],
    [
      "33. invalid JSON Pointer (no leading slash)",
      { effect: "write_irreversible", idPointer: "data.id", entityType: "order" },
    ],
    [
      "34. invalid JSON Pointer with __proto__",
      { effect: "write_irreversible", idPointer: "/__proto__/id", entityType: "order" },
    ],
    [
      "35. invalid entityType uppercase",
      { effect: "write_irreversible", entityType: "Order", idPointer: "/id" },
    ],
    [
      "36. preFlight assertion with no operators",
      {
        effect: "write_irreversible",
        preFlightRead: { tool: "get_order", args: {}, assert: [{ pointer: "/id" }] },
      },
    ],
    [
      "37. preFlight assertion gte > lte",
      {
        effect: "write_irreversible",
        preFlightRead: {
          tool: "get_order",
          args: {},
          assert: [{ pointer: "/amount", gte: 500, lte: 100 }],
        },
      },
    ],
    [
      "38. projection using disallowed root {{ result.id }}",
      {
        effect: "write_irreversible",
        projection: { template: { id: "{{ result.id }}" } },
      },
    ],
    [
      "39. preFlight args using disallowed root {{ result.id }}",
      {
        effect: "write_irreversible",
        preFlightRead: {
          tool: "get_order",
          args: { id: "{{ result.id }}" },
          assert: [{ pointer: "/ok", exists: true }],
        },
      },
    ],
    [
      "40. monetary invalid currency code",
      {
        effect: "write_irreversible",
        monetary: { amountPointer: "/amount", defaultCurrency: "usd" },
      },
    ],
  ];

  it.each(validCases)("accepts valid manifest: %s", (_label, input) => {
    const parsed = parseManifest(input);
    expect(parsed.version).toBe("v1");
  });

  it.each(invalidCases)("rejects invalid manifest: %s", (_label, input) => {
    expect(BranchWireManifestV1Schema.safeParse(input).success).toBe(false);
    expect(() => parseManifest(input)).toThrowError(ManifestError);
  });

  it("matches the committed JSON Schema snapshot in schemas/x-dryrail.v1.json and schemas/x-branchwire.v1.json", () => {
    const generated = exportManifestJsonSchema();
    expect(generated["$id"]).toBe(MANIFEST_JSON_SCHEMA_ID);
    for (const file of ["../schemas/x-dryrail.v1.json", "../schemas/x-branchwire.v1.json"]) {
      const committedRaw = readFileSync(resolve(here, file), "utf8");
      const committed = JSON.parse(committedRaw) as Record<string, unknown>;
      expect(generated).toEqual(committed);
    }
  });
});
