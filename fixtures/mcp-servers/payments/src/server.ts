import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  createFixtureApp,
  DEFAULT_FIXTURE_TENANT_ID,
  extractIdempotencyKey,
  type FixtureAppHandle,
  IDEMPOTENCY_SCHEMA_SQL,
  runIdempotent,
  type SandboxAuthOptions,
  TenantSandboxDbPool,
  toMcpToolResponse,
} from "@branchwire/fixture-shared";
import { z } from "zod";
import { PAYMENTS_MANIFESTS } from "./manifests.js";

const SCHEMA_SQL = `
${IDEMPOTENCY_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  refundable INTEGER NOT NULL CHECK (refundable IN (0, 1))
);

CREATE TABLE IF NOT EXISTS charges (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  order_id TEXT NULL REFERENCES orders(id),
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS refunds (
  id TEXT PRIMARY KEY,
  charge_id TEXT NULL REFERENCES charges(id),
  order_id TEXT NULL REFERENCES orders(id),
  amount INTEGER NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'succeeded', 'cancelled')),
  created_at INTEGER NOT NULL
);
`;

function seedPaymentsDb(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM refunds;
    DELETE FROM charges;
    DELETE FROM orders;
    DELETE FROM customers;
    DELETE FROM idempotency_records;
  `);

  db.prepare("INSERT INTO customers (id, email, name, created_at) VALUES (?, ?, ?, ?)").run(
    "cus_seed_1",
    "ada@example.com",
    "Ada Lovelace",
    1_700_000_000_000,
  );

  db.prepare(
    "INSERT INTO orders (id, customer_id, amount, currency, status, refundable) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("ord_refundable_1", "cus_seed_1", 2500, "USD", "paid", 1);

  db.prepare(
    "INSERT INTO orders (id, customer_id, amount, currency, status, refundable) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("ord_nonrefundable_1", "cus_seed_1", 1500, "USD", "final_sale", 0);

  db.prepare(
    "INSERT INTO charges (id, customer_id, order_id, amount, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("ch_seed_1", "cus_seed_1", "ord_refundable_1", 2500, "USD", "succeeded", 1_700_000_000_000);
}

export interface PaymentsFixtureOptions {
  readonly dbPath?: string;
  readonly enableTestEndpoints?: boolean;
  readonly sandboxAuth?: SandboxAuthOptions;
  readonly maxTenants?: number;
}

export function createPaymentsFixture(
  options: PaymentsFixtureOptions = {},
): FixtureAppHandle & { readonly db: DatabaseSync } {
  const pool = new TenantSandboxDbPool({
    schemaSql: SCHEMA_SQL,
    seedDb: seedPaymentsDb,
    ...(options.dbPath !== undefined ? { defaultDbPath: options.dbPath } : {}),
    ...(options.maxTenants !== undefined ? { maxTenants: options.maxTenants } : {}),
  });
  const defaultDb = pool.getDb(DEFAULT_FIXTURE_TENANT_ID);

  const handle = createFixtureApp({
    serviceName: "payments",
    manifests: PAYMENTS_MANIFESTS,
    ...(options.enableTestEndpoints !== undefined
      ? { enableTestEndpoints: options.enableTestEndpoints }
      : {}),
    ...(options.sandboxAuth !== undefined ? { sandboxAuth: options.sandboxAuth } : {}),
    resolveDb: (tenantId) => pool.getDb(tenantId),
    getState: (tenantId) => {
      const tenantDb = pool.getDb(tenantId);
      return {
        customers: tenantDb.prepare("SELECT * FROM customers ORDER BY id ASC").all(),
        orders: tenantDb.prepare("SELECT * FROM orders ORDER BY id ASC").all(),
        charges: tenantDb.prepare("SELECT * FROM charges ORDER BY id ASC").all(),
        refunds: tenantDb.prepare("SELECT * FROM refunds ORDER BY id ASC").all(),
        idempotencyRecords: tenantDb
          .prepare("SELECT * FROM idempotency_records ORDER BY idempotency_key ASC")
          .all(),
      };
    },
    resetState: (tenantId) => pool.reset(tenantId),
    registerTools: (server, ctx) => {
      const db = ctx.db ?? defaultDb;
      server.registerTool(
        "create_customer",
        {
          description: "Create a customer record in Payments",
          inputSchema: z.object({
            email: z.string().email(),
            name: z.string().min(1),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: false },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["create_customer"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "create_customer", args, () => {
            const id = `cus_${randomBytes(6).toString("hex")}`;
            const createdAt = Date.now();
            db.prepare(
              "INSERT INTO customers (id, email, name, created_at) VALUES (?, ?, ?, ?)",
            ).run(id, args.email, args.name, createdAt);
            return {
              structuredContent: { id, email: args.email, name: args.name, created_at: createdAt },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "get_customer",
        {
          description: "Retrieve a customer by ID",
          inputSchema: z.object({ id: z.string().min(1) }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["get_customer"] },
        },
        async ({ id }) => {
          const row = db
            .prepare("SELECT id, email, name, created_at FROM customers WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined;
          if (!row) {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: { code: "customer_not_found", message: `Customer "${id}" not found` },
              },
            });
          }
          return toMcpToolResponse({ structuredContent: row });
        },
      );

      server.registerTool(
        "get_order",
        {
          description: "Retrieve an order by ID including refundable status",
          inputSchema: z.object({ id: z.string().min(1) }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["get_order"] },
        },
        async ({ id }) => {
          const row = db
            .prepare(
              "SELECT id, customer_id, amount, currency, status, refundable FROM orders WHERE id = ?",
            )
            .get(id) as
            | {
                id: string;
                customer_id: string;
                amount: number;
                currency: string;
                status: string;
                refundable: number;
              }
            | undefined;
          if (!row) {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: { code: "order_not_found", message: `Order "${id}" not found` },
              },
            });
          }
          return toMcpToolResponse({
            structuredContent: {
              ...row,
              refundable: row.refundable === 1,
            },
          });
        },
      );

      server.registerTool(
        "get_charge",
        {
          description: "Retrieve a charge by ID",
          inputSchema: z.object({ id: z.string().min(1) }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["get_charge"] },
        },
        async ({ id }) => {
          const row = db
            .prepare(
              "SELECT id, customer_id, order_id, amount, currency, status, created_at FROM charges WHERE id = ?",
            )
            .get(id) as Record<string, unknown> | undefined;
          if (!row) {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: { code: "charge_not_found", message: `Charge "${id}" not found` },
              },
            });
          }
          return toMcpToolResponse({ structuredContent: row });
        },
      );

      server.registerTool(
        "create_charge",
        {
          description: "Charge a customer payment method",
          inputSchema: z.object({
            customer_id: z.string().min(1),
            amount: z.number().int().positive(),
            currency: z.string().length(3).default("USD"),
            order_id: z.string().optional(),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["create_charge"] },
        },
        async (args) => {
          if (ctx.activeFault?.mode === "card_declined") {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: {
                  code: "card_declined",
                  message: "Your card was declined (injected fixture fault).",
                },
              },
            });
          }

          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "create_charge", args, () => {
            const customer = db
              .prepare("SELECT id FROM customers WHERE id = ?")
              .get(args.customer_id);
            if (!customer) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "customer_not_found",
                    message: `Customer "${args.customer_id}" not found`,
                  },
                },
              };
            }
            const id = `ch_${randomBytes(6).toString("hex")}`;
            const createdAt = Date.now();
            const currency = args.currency.toUpperCase();
            db.prepare(
              "INSERT INTO charges (id, customer_id, order_id, amount, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ).run(
              id,
              args.customer_id,
              args.order_id ?? null,
              args.amount,
              currency,
              "succeeded",
              createdAt,
            );
            return {
              structuredContent: {
                id,
                customer_id: args.customer_id,
                order_id: args.order_id ?? null,
                amount: args.amount,
                currency,
                status: "succeeded",
                created_at: createdAt,
              },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      const insertRefundRecord = (params: {
        chargeId: string | null;
        orderId: string | null;
        amount: number;
        currency: string;
      }) => {
        const id = `re_${randomBytes(6).toString("hex")}`;
        const createdAt = Date.now();
        const currency = params.currency.toUpperCase();
        db.prepare(
          "INSERT INTO refunds (id, charge_id, order_id, amount, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(id, params.chargeId, params.orderId, params.amount, currency, "pending", createdAt);
        return {
          structuredContent: {
            id,
            charge_id: params.chargeId,
            order_id: params.orderId,
            amount: params.amount,
            currency,
            status: "pending",
            created_at: createdAt,
          },
        };
      };

      server.registerTool(
        "refund_charge",
        {
          description: "Issue a pending refund for a succeeded charge",
          inputSchema: z.object({
            charge_id: z.string().min(1),
            amount: z.number().int().positive(),
            currency: z.string().length(3).default("USD"),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["refund_charge"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "refund_charge", args, () => {
            const ch = db
              .prepare("SELECT id, amount, status FROM charges WHERE id = ?")
              .get(args.charge_id) as { id: string; amount: number; status: string } | undefined;
            if (!ch) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "charge_not_found",
                    message: `Charge "${args.charge_id}" not found`,
                  },
                },
              };
            }
            if (ch.status !== "succeeded") {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "charge_not_refundable",
                    message: `Charge "${args.charge_id}" has status "${ch.status}"`,
                  },
                },
              };
            }
            if (args.amount > ch.amount) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "amount_exceeds_charge",
                    message: "Refund amount exceeds charge amount",
                  },
                },
              };
            }
            return insertRefundRecord({
              chargeId: args.charge_id,
              orderId: null,
              amount: args.amount,
              currency: args.currency,
            });
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "refund_order",
        {
          description: "Issue a pending refund for a refundable order",
          inputSchema: z.object({
            order_id: z.string().min(1),
            amount: z.number().int().positive(),
            currency: z.string().length(3).default("USD"),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["refund_order"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "refund_order", args, () => {
            const ord = db
              .prepare("SELECT id, refundable, amount FROM orders WHERE id = ?")
              .get(args.order_id) as { id: string; refundable: number; amount: number } | undefined;
            if (!ord) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "order_not_found",
                    message: `Order "${args.order_id}" not found`,
                  },
                },
              };
            }
            if (ord.refundable !== 1) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "order_not_refundable",
                    message: `Order "${args.order_id}" is not refundable`,
                  },
                },
              };
            }
            if (args.amount > ord.amount) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "amount_exceeds_order",
                    message: "Refund amount exceeds order amount",
                  },
                },
              };
            }
            return insertRefundRecord({
              chargeId: null,
              orderId: args.order_id,
              amount: args.amount,
              currency: args.currency,
            });
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "cancel_refund",
        {
          description: "Cancel a pending refund (compensating action)",
          inputSchema: z.object({
            id: z.string().min(1),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": PAYMENTS_MANIFESTS["cancel_refund"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "cancel_refund", args, () => {
            const existing = db
              .prepare("SELECT id, status FROM refunds WHERE id = ?")
              .get(args.id) as { id: string; status: string } | undefined;
            if (!existing) {
              return {
                isError: true,
                structuredContent: {
                  error: { code: "refund_not_found", message: `Refund "${args.id}" not found` },
                },
              };
            }
            if (existing.status === "succeeded") {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "refund_already_settled",
                    message: `Refund "${args.id}" has already settled`,
                  },
                },
              };
            }
            db.prepare("UPDATE refunds SET status = 'cancelled' WHERE id = ?").run(args.id);
            return {
              structuredContent: { id: args.id, status: "cancelled" },
            };
          });
          return toMcpToolResponse(payload);
        },
      );
    },
  });

  return {
    ...handle,
    db: defaultDb,
    close: async () => {
      await handle.close();
      pool.close();
    },
  };
}
