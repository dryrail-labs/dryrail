import type { BranchWireManifestV1Input } from "@dryrail/manifest";

export const CRM_MANIFESTS: Record<string, BranchWireManifestV1Input> = {
  get_contact: {
    version: "v1",
    effect: "read",
    readSemantics: {
      entityType: "contact",
      targetArgPointer: "/id",
    },
  },
  list_contacts: {
    version: "v1",
    effect: "read",
    listSemantics: {
      entityType: "contact",
      itemsPointer: "/items",
      idPointer: "/id",
      filterArgs: {
        email: "/email",
        tier: "/tier",
      },
    },
  },
  create_contact: {
    version: "v1",
    effect: "write_compensatable",
    operation: "insert",
    entityType: "contact",
    idPointer: "/id",
    mergeable: true,
    projection: {
      template: {
        id: "{{ $symbolicId }}",
        email: "{{ args.email }}",
        name: "{{ args.name }}",
        tier: "{{ args.tier }}",
      },
    },
    compensateWith: {
      tool: "delete_contact",
      args: { id: "{{ result.id }}" },
    },
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  update_contact: {
    version: "v1",
    effect: "write_irreversible",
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
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  delete_contact: {
    version: "v1",
    effect: "write_irreversible",
    operation: "delete",
    entityType: "contact",
    targetArgPointer: "/id",
    idempotency: { strategy: "header", name: "Idempotency-Key" },
  },
  send_email: {
    version: "v1",
    effect: "write_irreversible",
    operation: "action",
    idempotency: { strategy: "none" },
    // Terminal step only in compiled DAGs; never auto-retried during Saga execution due to `idempotency: none`.
    description: "Appends an email to the CRM outbox; cannot be unsent once dispatched.",
  },
};
