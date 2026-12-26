import type { BranchWireManifestV1Input } from "@dryrail/manifest";

export const PAYMENTS_MANIFESTS: Record<string, BranchWireManifestV1Input> = {
  get_customer: {
    version: "v1",
    effect: "read",
    readSemantics: {
      entityType: "customer",
      targetArgPointer: "/id",
    },
  },
  get_order: {
    version: "v1",
    effect: "read",
    readSemantics: {
      entityType: "order",
      targetArgPointer: "/id",
    },
  },
  get_charge: {
    version: "v1",
    effect: "read",
    readSemantics: {
      entityType: "charge",
      targetArgPointer: "/id",
    },
  },
  create_customer: {
    version: "v1",
    effect: "write_irreversible",
    operation: "insert",
    entityType: "customer",
    idPointer: "/id",
    projection: {
      template: {
        id: "{{ $symbolicId }}",
        email: "{{ args.email }}",
        name: "{{ args.name }}",
      },
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  create_charge: {
    version: "v1",
    effect: "write_compensatable",
    operation: "insert",
    entityType: "charge",
    idPointer: "/id",
    projection: {
      template: {
        id: "{{ $symbolicId }}",
        customer_id: "{{ args.customer_id }}",
        amount: "{{ args.amount }}",
        currency: "{{ args.currency }}",
        status: "succeeded",
      },
    },
    preFlightRead: {
      tool: "get_customer",
      args: { id: "{{ args.customer_id }}" },
      assert: [{ pointer: "/id", exists: true }],
    },
    compensateWith: {
      // Compensations are not recursively compensated during Saga rollback; permanent refund_charge failure transitions the run to `stuck`.
      tool: "refund_charge",
      args: {
        charge_id: "{{ result.id }}",
        amount: "{{ args.amount }}",
      },
    },
    monetary: {
      amountPointer: "/amount",
      currencyPointer: "/currency",
      defaultCurrency: "USD",
      source: "args",
      unitScale: 0.01,
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  refund_charge: {
    version: "v1",
    effect: "write_compensatable",
    operation: "insert",
    entityType: "refund",
    idPointer: "/id",
    projection: {
      template: {
        id: "{{ $symbolicId }}",
        charge_id: "{{ args.charge_id }}",
        amount: "{{ args.amount }}",
        status: "pending",
      },
    },
    preFlightRead: {
      tool: "get_charge",
      args: { id: "{{ args.charge_id }}" },
      assert: [{ pointer: "/status", equals: "succeeded" }],
    },
    compensateWith: {
      tool: "cancel_refund",
      args: { id: "{{ result.id }}" },
    },
    monetary: {
      amountPointer: "/amount",
      currencyPointer: "/currency",
      defaultCurrency: "USD",
      source: "args",
      unitScale: 0.01,
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  refund_order: {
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
      assert: [{ pointer: "/refundable", equals: true }],
    },
    compensateWith: {
      tool: "cancel_refund",
      args: { id: "{{ result.id }}" },
    },
    monetary: {
      amountPointer: "/amount",
      currencyPointer: "/currency",
      defaultCurrency: "USD",
      source: "args",
      unitScale: 0.01,
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  cancel_refund: {
    version: "v1",
    effect: "write_irreversible",
    operation: "delete",
    entityType: "refund",
    targetArgPointer: "/id",
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
};
