import { describe, expect, it } from "vitest";
import { defineConfig, ManifestError, ManifestRegistry } from "../src/index.js";

describe("ManifestRegistry & fail-closed policy", () => {
  it("blocks tools without x-branchwire unless readOnlyHint is explicitly true", () => {
    const registry = new ManifestRegistry();
    const classified = registry.overlayServerTools("payments", [
      {
        name: "get_order",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      },
      {
        name: "delete_customer",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: true },
      },
      {
        name: "mystery_tool",
        inputSchema: { type: "object" },
      },
      {
        name: "contradictory_tool",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
      {
        name: "non_destructive_without_readonly",
        inputSchema: { type: "object" },
        annotations: { destructiveHint: false },
      },
    ]);

    expect(classified).toHaveLength(5);
    expect(registry.assertShadowAllowed("payments", "get_order").effectiveEffect).toBe("read");

    for (const blockedName of [
      "delete_customer",
      "mystery_tool",
      "contradictory_tool",
      "non_destructive_without_readonly",
    ]) {
      const resolved = registry.resolveTool("payments", blockedName);
      expect(resolved?.blockedInShadow).toBe(true);
      expect(resolved?.effectiveEffect).toBe("write_irreversible");
      expect(() => registry.assertShadowAllowed("payments", blockedName)).toThrowError(
        ManifestError,
      );
    }
  });

  it("overlays config manifests over upstream tools and exposes coherent MCP annotations", () => {
    const config = defineConfig({
      servers: {
        payments: {
          tools: {
            get_order: { effect: "read" },
            create_refund: {
              effect: "write_compensatable",
              operation: "insert",
              entityType: "refund",
              idPointer: "/id",
              preFlightRead: {
                tool: "get_order",
                args: { id: "{{ args.order_id }}" },
                assert: [{ pointer: "/refundable", equals: true }],
              },
              compensateWith: {
                tool: "cancel_refund",
                args: { id: "{{ result.id }}" },
              },
            },
            cancel_refund: {
              effect: "write_irreversible",
              operation: "delete",
              entityType: "refund",
              targetArgPointer: "/id",
            },
          },
        },
      },
    });

    const registry = new ManifestRegistry(config);
    registry.overlayServerTools("payments", [
      { name: "get_order", inputSchema: { type: "object" } },
      { name: "create_refund", inputSchema: { type: "object" } },
      { name: "cancel_refund", inputSchema: { type: "object" } },
    ]);

    const refund = registry.assertShadowAllowed("payments", "create_refund");
    expect(refund.source).toBe("explicit_config");
    expect(refund.effectiveEffect).toBe("write_compensatable");

    const toolsList = registry.toMcpToolsList("payments");
    expect(toolsList.find((t) => t.name === "get_order")?.annotations?.readOnlyHint).toBe(true);
    expect(toolsList.find((t) => t.name === "cancel_refund")?.annotations?.destructiveHint).toBe(
      true,
    );
  });

  it("rejects broken server cross-references (missing compensation, write used as preFlight, self-compensation)", () => {
    const missingCompRegistry = new ManifestRegistry({
      servers: {
        s1: {
          tools: {
            create_x: {
              effect: "write_compensatable",
              compensateWith: { tool: "does_not_exist", args: {} },
            },
          },
        },
      },
    });
    expect(() =>
      missingCompRegistry.overlayServerTools("s1", [{ name: "create_x", inputSchema: {} }]),
    ).toThrowError(ManifestError);

    const writeAsPreflight = new ManifestRegistry({
      servers: {
        s1: {
          tools: {
            mutate_first: { effect: "write_irreversible" },
            create_y: {
              effect: "write_irreversible",
              preFlightRead: {
                tool: "mutate_first",
                args: {},
                assert: [{ pointer: "/ok", exists: true }],
              },
            },
          },
        },
      },
    });
    expect(() =>
      writeAsPreflight.overlayServerTools("s1", [
        { name: "mutate_first", inputSchema: {} },
        { name: "create_y", inputSchema: {} },
      ]),
    ).toThrowError(ManifestError);

    const selfComp = new ManifestRegistry({
      servers: {
        s1: {
          tools: {
            loop: {
              effect: "write_compensatable",
              compensateWith: { tool: "loop", args: {} },
            },
          },
        },
      },
    });
    expect(() =>
      selfComp.overlayServerTools("s1", [{ name: "loop", inputSchema: {} }]),
    ).toThrowError(ManifestError);
  });

  it("rejects config manifests referencing tools absent from upstream tools/list", () => {
    const registry = new ManifestRegistry({
      servers: {
        crm: {
          tools: {
            ghost_tool: { effect: "read" },
          },
        },
      },
    });
    expect(() => registry.overlayServerTools("crm", [])).toThrowError(ManifestError);
  });

  it("rejects mismatched template args and compensation pre-flight arg dependencies (BW_MANIFEST_SERVER_VALIDATION)", () => {
    // Reproduces the original payments bug: create_charge compensates with refund_charge({ charge_id, amount }),
    // while refund_charge.preFlightRead references {{ args.order_id }}.
    const brokenPayments = new ManifestRegistry({
      servers: {
        payments: {
          tools: {
            get_order: { effect: "read" },
            create_charge: {
              effect: "write_compensatable",
              operation: "insert",
              entityType: "charge",
              idPointer: "/id",
              compensateWith: {
                tool: "refund_charge",
                args: { charge_id: "{{ result.id }}", amount: "{{ args.amount }}" },
              },
            },
            refund_charge: {
              effect: "write_compensatable",
              operation: "insert",
              entityType: "refund",
              idPointer: "/id",
              preFlightRead: {
                tool: "get_order",
                args: { id: "{{ args.order_id }}" },
                assert: [{ pointer: "/refundable", equals: true }],
              },
              compensateWith: {
                tool: "cancel_refund",
                args: { id: "{{ result.id }}" },
              },
            },
            cancel_refund: {
              effect: "write_irreversible",
              operation: "delete",
              entityType: "refund",
              targetArgPointer: "/id",
            },
          },
        },
      },
    });

    try {
      brokenPayments.overlayServerTools("payments", [
        {
          name: "get_order",
          inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        },
        {
          name: "create_charge",
          inputSchema: {
            type: "object",
            required: ["customer_id", "amount"],
            properties: { customer_id: { type: "string" }, amount: { type: "integer" } },
          },
        },
        {
          name: "refund_charge",
          inputSchema: {
            type: "object",
            required: ["amount"],
            properties: {
              charge_id: { type: "string" },
              order_id: { type: "string" },
              amount: { type: "integer" },
            },
          },
        },
        {
          name: "cancel_refund",
          inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
        },
      ]);
      expect.unreachable("Expected BW_MANIFEST_SERVER_VALIDATION");
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      const manifestErr = err as ManifestError;
      expect(manifestErr.code).toBe("BW_MANIFEST_SERVER_VALIDATION");
      expect(
        manifestErr.issues.some((i) => i.path === "/payments/create_charge/compensateWith/args"),
      ).toBe(true);
    }

    // Rejects unknown args.* in projection/preFlightRead/idempotency and missing required compensator args
    const badTemplates = new ManifestRegistry({
      servers: {
        s1: {
          tools: {
            lookup: { effect: "read" },
            create_item: {
              effect: "write_compensatable",
              operation: "insert",
              entityType: "item",
              idPointer: "/id",
              projection: { template: { id: "{{ $symbolicId }}", bad: "{{ args.missing_prop }}" } },
              preFlightRead: {
                tool: "lookup",
                args: { id: "{{ args.ghost_preflight }}" },
                assert: [{ pointer: "/ok", exists: true }],
              },
              compensateWith: {
                tool: "delete_item",
                args: { extra_key: "{{ result.id }}" },
              },
              idempotency: {
                strategy: "dedupe_read",
                tool: "lookup",
                args: { id: "{{ args.ghost_idem }}" },
              },
            },
            delete_item: {
              effect: "write_irreversible",
              operation: "delete",
              entityType: "item",
              targetArgPointer: "/id",
            },
          },
        },
      },
    });

    try {
      badTemplates.overlayServerTools("s1", [
        { name: "lookup", inputSchema: { type: "object" } },
        {
          name: "create_item",
          inputSchema: {
            type: "object",
            properties: { name: { type: "string" } },
            additionalProperties: false,
          },
        },
        {
          name: "delete_item",
          inputSchema: {
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
            additionalProperties: false,
          },
        },
      ]);
      expect.unreachable("Expected BW_MANIFEST_SERVER_VALIDATION");
    } catch (err) {
      expect(err).toBeInstanceOf(ManifestError);
      const manifestErr = err as ManifestError;
      expect(manifestErr.code).toBe("BW_MANIFEST_SERVER_VALIDATION");
      const paths = manifestErr.issues.map((i) => i.path);
      expect(paths).toContain("/s1/create_item/projection/template");
      expect(paths).toContain("/s1/create_item/preFlightRead/args");
      expect(paths).toContain("/s1/create_item/idempotency/args");
      expect(paths).toContain("/s1/create_item/compensateWith/args/extra_key");
      expect(paths).toContain("/s1/create_item/compensateWith/args");
    }
  });

  it("rejects duplicate upstream tools, invalid dedupe_read targets, and unregistered lookups", () => {
    const registry = new ManifestRegistry();
    expect(registry.toMcpToolsList("unknown_server")).toEqual([]);
    expect(() => registry.assertShadowAllowed("unknown_server", "any_tool")).toThrowError(
      ManifestError,
    );

    expect(() =>
      registry.overlayServerTools("dup", [
        { name: "ping", inputSchema: {}, annotations: { readOnlyHint: true } },
        { name: "ping", inputSchema: {}, annotations: { readOnlyHint: true } },
      ]),
    ).toThrowError(ManifestError);

    const badDedupe = new ManifestRegistry({
      servers: {
        s1: {
          tools: {
            writer: { effect: "write_irreversible" },
            action_a: {
              effect: "write_irreversible",
              idempotency: { strategy: "dedupe_read", tool: "missing_read", args: {} },
            },
            action_b: {
              effect: "write_irreversible",
              idempotency: { strategy: "dedupe_read", tool: "writer", args: {} },
            },
          },
        },
      },
    });
    expect(() =>
      badDedupe.overlayServerTools("s1", [
        { name: "writer", inputSchema: {} },
        { name: "action_a", inputSchema: {} },
        { name: "action_b", inputSchema: {} },
      ]),
    ).toThrowError(ManifestError);
  });

  it("Fix 11: validates monetary.amountPointer against closed inputSchema.properties and numeric types", () => {
    const missingField = new ManifestRegistry({
      servers: {
        pay: {
          tools: {
            charge: {
              effect: "write_irreversible",
              monetary: {
                amountPointer: "/missing_amount",
                source: "args",
                unitScale: 1,
              },
            },
          },
        },
      },
    });
    expect(() =>
      missingField.overlayServerTools("pay", [
        {
          name: "charge",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { order_id: { type: "string" } },
          },
        },
      ]),
    ).toThrowError(ManifestError);

    const wrongType = new ManifestRegistry({
      servers: {
        pay: {
          tools: {
            charge: {
              effect: "write_irreversible",
              monetary: {
                amountPointer: "/amount_label",
                source: "args",
                unitScale: 1,
              },
            },
          },
        },
      },
    });
    expect(() =>
      wrongType.overlayServerTools("pay", [
        {
          name: "charge",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { amount_label: { type: "string" } },
          },
        },
      ]),
    ).toThrowError(ManifestError);

    const valid = new ManifestRegistry({
      servers: {
        pay: {
          tools: {
            charge: {
              effect: "write_irreversible",
              monetary: {
                amountPointer: "/amount",
                source: "args",
                unitScale: 0.01,
              },
            },
          },
        },
      },
    });
    expect(() =>
      valid.overlayServerTools("pay", [
        {
          name: "charge",
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: { amount: { type: "integer" } },
          },
        },
      ]),
    ).not.toThrow();
  });

  it("rejects invalid idPointer against closed outputSchema", () => {
    const badIdRegistry = new ManifestRegistry();
    expect(() =>
      badIdRegistry.overlayServerTools("bad_id", [
        {
          name: "create_thing",
          inputSchema: { type: "object", properties: {} },
          outputSchema: {
            type: "object",
            properties: { record_id: { type: "string" } },
            additionalProperties: false,
          },
          "x-branchwire": {
            effect: "write_irreversible",
            operation: "insert",
            entityType: "thing",
            idPointer: "/id",
          },
        },
      ]),
    ).toThrowError(/outputSchema\.properties/);
  });

  it("accepts canonical x-dryrail manifests alongside x-branchwire aliases", () => {
    const registry = new ManifestRegistry();
    registry.overlayServerTools("crm", [
      {
        name: "create_note",
        inputSchema: { type: "object", properties: { body: { type: "string" } } },
        "x-dryrail": {
          version: "v1",
          effect: "write_compensatable",
          operation: "insert",
          entityType: "note",
          idPointer: "/id",
          mergeable: false,
          compensateWith: { tool: "delete_note", args: { id: "$.result.id" } },
        },
      },
      {
        name: "delete_note",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        "x-dryrail": {
          version: "v1",
          effect: "write_irreversible",
          operation: "delete",
          entityType: "note",
          targetArgPointer: "/id",
        },
      },
    ]);

    const resolved = registry.resolveTool("crm", "create_note");
    expect(resolved?.blockedInShadow).toBe(false);
    expect(resolved?.effectiveEffect).toBe("write_compensatable");
    expect(resolved?.tool["x-dryrail"]?.effect).toBe("write_compensatable");
    expect(resolved?.tool["x-branchwire"]?.effect).toBe("write_compensatable");
  });
});
