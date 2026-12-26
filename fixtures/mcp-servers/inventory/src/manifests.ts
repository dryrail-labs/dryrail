import type { BranchWireManifestV1Input } from "@dryrail/manifest";

export const INVENTORY_MANIFESTS: Record<string, BranchWireManifestV1Input> = {
  get_stock: {
    version: "v1",
    effect: "read",
    readSemantics: {
      entityType: "inventory_item",
      targetArgPointer: "/sku",
    },
  },
  reserve_stock: {
    version: "v1",
    effect: "write_compensatable",
    operation: "insert",
    entityType: "stock_reservation",
    idPointer: "/id",
    projection: {
      template: {
        id: "{{ $symbolicId }}",
        sku: "{{ args.sku }}",
        qty: "{{ args.qty }}",
        status: "reserved",
      },
    },
    preFlightRead: {
      tool: "get_stock",
      args: { sku: "{{ args.sku }}" },
      assert: [{ pointer: "/available", gte: 1 }],
    },
    compensateWith: {
      tool: "release_stock",
      args: { reservation_id: "{{ result.id }}" },
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  release_stock: {
    version: "v1",
    effect: "write_irreversible",
    operation: "delete",
    entityType: "stock_reservation",
    targetArgPointer: "/reservation_id",
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  adjust_stock: {
    version: "v1",
    effect: "write_irreversible",
    operation: "action",
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
};
