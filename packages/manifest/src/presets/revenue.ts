import { type BranchWireManifestV1, parseManifest } from "../schema.js";
import type { ManifestPreset } from "./types.js";

function m(input: Record<string, unknown>): BranchWireManifestV1 {
  return parseManifest(input);
}

export const STRIPE_V1_PRESET: ManifestPreset = {
  id: "stripe-v1",
  vendor: "Stripe",
  version: "v1",
  category: "revenue",
  displayName: "Stripe MCP",
  officialPackageOrUrl: "https://mcp.stripe.com (@stripe/agent-toolkit)",
  description:
    "Conservative revenue-safe manifest for Stripe MCP: reads auto-approved, mutations require approval, refunds and subscription cancellations strictly irreversible.",
  tools: {
    retrieve_balance: m({ effect: "read", reviewStatus: "auto_safe" }),
    list_customers: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: {
        entityType: "customer",
        itemsPointer: "/data",
        idPointer: "/id",
        filterArgs: { email: "/email" },
      },
    }),
    create_customer: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "customer",
      idPointer: "/id",
      projection: {
        template: { id: "{{ $symbolicId }}", name: "{{ args.name }}", email: "{{ args.email }}" },
      },
      idempotency: { strategy: "header", name: "Idempotency-Key" },
      reviewStatus: "approved",
    }),
    list_products: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "product", itemsPointer: "/data", idPointer: "/id" },
    }),
    create_product: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "product",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          name: "{{ args.name }}",
          description: "{{ args.description }}",
        },
      },
      idempotency: { strategy: "header", name: "Idempotency-Key" },
      reviewStatus: "approved",
    }),
    list_prices: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: {
        entityType: "price",
        itemsPointer: "/data",
        idPointer: "/id",
        filterArgs: { product: "/product" },
      },
    }),
    create_price: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "price",
      idPointer: "/id",
      monetary: {
        amountPointer: "/unit_amount",
        currencyPointer: "/currency",
        source: "args",
        unitScale: 0.01,
      },
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          product: "{{ args.product }}",
          unit_amount: "{{ args.unit_amount }}",
          currency: "{{ args.currency }}",
        },
      },
      reviewStatus: "approved",
    }),
    list_payment_intents: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: {
        entityType: "payment_intent",
        itemsPointer: "/data",
        idPointer: "/id",
        filterArgs: { customer: "/customer" },
      },
    }),
    create_payment_link: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "payment_link",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          price: "{{ args.price }}",
          quantity: "{{ args.quantity }}",
        },
      },
      reviewStatus: "approved",
    }),
    list_invoices: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: {
        entityType: "invoice",
        itemsPointer: "/data",
        idPointer: "/id",
        filterArgs: { customer: "/customer" },
      },
    }),
    create_invoice: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "invoice",
      idPointer: "/id",
      projection: {
        template: { id: "{{ $symbolicId }}", customer: "{{ args.customer }}" },
      },
      reviewStatus: "approved",
    }),
    create_invoice_item: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "invoice_item",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          customer: "{{ args.customer }}",
          price: "{{ args.price }}",
          invoice: "{{ args.invoice }}",
        },
      },
      reviewStatus: "approved",
    }),
    finalize_invoice: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "invoice",
      reviewStatus: "approved",
    }),
    list_subscriptions: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: {
        entityType: "subscription",
        itemsPointer: "/data",
        idPointer: "/id",
        filterArgs: { customer: "/customer" },
      },
    }),
    cancel_subscription: m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "subscription",
      targetArgPointer: "/subscription_id",
      reviewStatus: "approved",
    }),
    create_refund: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "refund",
      idPointer: "/id",
      monetary: {
        amountPointer: "/amount",
        defaultCurrency: "USD",
        source: "args",
        unitScale: 0.01,
      },
      idempotency: { strategy: "header", name: "Idempotency-Key" },
      reviewStatus: "approved",
    }),
    create_coupon: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "coupon",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          name: "{{ args.name }}",
          duration: "{{ args.duration }}",
        },
      },
      reviewStatus: "approved",
    }),
  },
};

export const HUBSPOT_V1_PRESET: ManifestPreset = {
  id: "hubspot-v1",
  vendor: "HubSpot",
  version: "v1",
  category: "revenue",
  displayName: "HubSpot CRM MCP",
  officialPackageOrUrl: "@hubspot/mcp-server",
  description:
    "Manifest for HubSpot official CRM MCP server: read/search/association discovery allowed in shadow, batch writes and engagements gated as irreversible.",
  tools: {
    "hubspot-get-user-details": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-get-schemas": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-list-objects": m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "crm_object", itemsPointer: "/results", idPointer: "/id" },
    }),
    "hubspot-search-objects": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-batch-read-objects": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-list-associations": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-get-association-definitions": m({ effect: "read", reviewStatus: "auto_safe" }),
    "hubspot-batch-create-objects": m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "crm_object",
      reviewStatus: "approved",
    }),
    "hubspot-batch-update-objects": m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "crm_object",
      reviewStatus: "approved",
    }),
    "hubspot-create-engagement": m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "engagement",
      idPointer: "/id",
      projection: {
        template: { id: "{{ $symbolicId }}", type: "{{ args.type }}" },
      },
      reviewStatus: "approved",
    }),
    "hubspot-update-engagement": m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "engagement",
      targetArgPointer: "/engagementId",
      reviewStatus: "approved",
    }),
    "hubspot-create-association": m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "association",
      reviewStatus: "approved",
    }),
  },
};

export const SHOPIFY_V1_PRESET: ManifestPreset = {
  id: "shopify-v1",
  vendor: "Shopify",
  version: "v1",
  category: "revenue",
  displayName: "Shopify Storefront & UCP MCP",
  officialPackageOrUrl: "https://{shop}.myshopify.com/api/ucp/mcp",
  description:
    "Manifest for Shopify Universal Commerce Protocol (UCP) and Storefront MCP endpoints: catalog and policy reads allowed, cart mutations gated.",
  tools: {
    search_catalog: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_cart: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "cart", targetArgPointer: "/cart_id" },
    }),
    update_cart: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "cart",
      reviewStatus: "approved",
    }),
    search_shop_policies_and_faqs: m({ effect: "read", reviewStatus: "auto_safe" }),
  },
};

export const ZENDESK_V1_PRESET: ManifestPreset = {
  id: "zendesk-v1",
  vendor: "Zendesk",
  version: "v1",
  category: "revenue",
  displayName: "Zendesk Support MCP",
  officialPackageOrUrl: "reminia/zendesk-mcp-server",
  description:
    "Manifest for Zendesk Support MCP: ticket/comment reads and search allowed, ticket creation and updates gated with pre-flight state capture.",
  tools: {
    get_ticket: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "ticket", targetArgPointer: "/ticket_id" },
    }),
    get_ticket_comments: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "ticket_comment", targetArgPointer: "/ticket_id" },
    }),
    search: m({ effect: "read", reviewStatus: "auto_safe" }),
    create_ticket: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "ticket",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          subject: "{{ args.subject }}",
          priority: "{{ args.priority }}",
          status: "{{ args.status }}",
        },
      },
      reviewStatus: "approved",
    }),
    update_ticket: m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "ticket",
      targetArgPointer: "/ticket_id",
      preFlightRead: {
        tool: "get_ticket",
        args: { ticket_id: "{{ args.ticket_id }}" },
        assert: [{ pointer: "/id", exists: true }],
        capturePrevious: true,
      },
      reviewStatus: "approved",
    }),
  },
};

export const REVENUE_PRESETS: readonly ManifestPreset[] = [
  STRIPE_V1_PRESET,
  HUBSPOT_V1_PRESET,
  SHOPIFY_V1_PRESET,
  ZENDESK_V1_PRESET,
];
