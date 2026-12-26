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
import { INVENTORY_MANIFESTS } from "./manifests.js";

const SCHEMA_SQL = `
${IDEMPOTENCY_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS inventory_items (
  sku TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  available INTEGER NOT NULL CHECK (available >= 0),
  reserved INTEGER NOT NULL CHECK (reserved >= 0)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id TEXT PRIMARY KEY,
  sku TEXT NOT NULL REFERENCES inventory_items(sku),
  qty INTEGER NOT NULL CHECK (qty > 0),
  order_ref TEXT NULL,
  created_at INTEGER NOT NULL
);
`;

function seedInventoryDb(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM stock_reservations;
    DELETE FROM inventory_items;
    DELETE FROM idempotency_records;
  `);

  const stmt = db.prepare(
    "INSERT INTO inventory_items (sku, name, available, reserved) VALUES (?, ?, ?, ?)",
  );
  stmt.run("SKU-WIDGET-1", "Precision Widget", 10, 0);
  stmt.run("SKU-LIMITED-1", "Limited Gadget", 1, 0);
  stmt.run("SKU-OUT-1", "Out of Stock Item", 0, 0);
}

export interface InventoryFixtureOptions {
  readonly dbPath?: string;
  readonly enableTestEndpoints?: boolean;
  readonly sandboxAuth?: SandboxAuthOptions;
  readonly maxTenants?: number;
}

export function createInventoryFixture(
  options: InventoryFixtureOptions = {},
): FixtureAppHandle & { readonly db: DatabaseSync } {
  const pool = new TenantSandboxDbPool({
    schemaSql: SCHEMA_SQL,
    seedDb: seedInventoryDb,
    ...(options.dbPath !== undefined ? { defaultDbPath: options.dbPath } : {}),
    ...(options.maxTenants !== undefined ? { maxTenants: options.maxTenants } : {}),
  });
  const defaultDb = pool.getDb(DEFAULT_FIXTURE_TENANT_ID);

  const handle = createFixtureApp({
    serviceName: "inventory",
    manifests: INVENTORY_MANIFESTS,
    ...(options.enableTestEndpoints !== undefined
      ? { enableTestEndpoints: options.enableTestEndpoints }
      : {}),
    ...(options.sandboxAuth !== undefined ? { sandboxAuth: options.sandboxAuth } : {}),
    resolveDb: (tenantId) => pool.getDb(tenantId),
    getState: (tenantId) => {
      const tenantDb = pool.getDb(tenantId);
      return {
        items: tenantDb.prepare("SELECT * FROM inventory_items ORDER BY sku ASC").all(),
        reservations: tenantDb.prepare("SELECT * FROM stock_reservations ORDER BY id ASC").all(),
      };
    },
    resetState: (tenantId) => pool.reset(tenantId),
    registerTools: (server, ctx) => {
      const db = ctx.db ?? defaultDb;
      server.registerTool(
        "get_stock",
        {
          description: "Get available and reserved stock counts for a SKU",
          inputSchema: z.object({ sku: z.string().min(1) }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": INVENTORY_MANIFESTS["get_stock"] },
        },
        async ({ sku }) => {
          const row = db
            .prepare("SELECT sku, name, available, reserved FROM inventory_items WHERE sku = ?")
            .get(sku) as Record<string, unknown> | undefined;
          if (!row) {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: { code: "sku_not_found", message: `SKU "${sku}" not found` },
              },
            });
          }
          return toMcpToolResponse({ structuredContent: row });
        },
      );

      server.registerTool(
        "reserve_stock",
        {
          description: "Reserve inventory units for an order",
          inputSchema: z.object({
            sku: z.string().min(1),
            qty: z.number().int().positive(),
            order_ref: z.string().optional(),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": INVENTORY_MANIFESTS["reserve_stock"] },
        },
        async (args) => {
          if (ctx.activeFault?.mode === "out_of_stock") {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: {
                  code: "out_of_stock",
                  message: `SKU "${args.sku}" is out of stock (injected fixture fault).`,
                },
              },
            });
          }

          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "reserve_stock", args, () => {
            const item = db
              .prepare("SELECT sku, available, reserved FROM inventory_items WHERE sku = ?")
              .get(args.sku) as { sku: string; available: number; reserved: number } | undefined;
            if (!item) {
              return {
                isError: true,
                structuredContent: {
                  error: { code: "sku_not_found", message: `SKU "${args.sku}" not found` },
                },
              };
            }
            if (item.available < args.qty) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "out_of_stock",
                    message: `Insufficient stock for "${args.sku}": requested ${args.qty}, available ${item.available}`,
                  },
                },
              };
            }

            const id = `res_${randomBytes(6).toString("hex")}`;
            const createdAt = Date.now();
            db.prepare(
              "UPDATE inventory_items SET available = available - ?, reserved = reserved + ? WHERE sku = ?",
            ).run(args.qty, args.qty, args.sku);
            db.prepare(
              "INSERT INTO stock_reservations (id, sku, qty, order_ref, created_at) VALUES (?, ?, ?, ?, ?)",
            ).run(id, args.sku, args.qty, args.order_ref ?? null, createdAt);

            return {
              structuredContent: {
                id,
                sku: args.sku,
                qty: args.qty,
                order_ref: args.order_ref ?? null,
                status: "reserved",
                created_at: createdAt,
              },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "release_stock",
        {
          description: "Release a stock reservation back into available inventory",
          inputSchema: z.object({
            reservation_id: z.string().min(1),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": INVENTORY_MANIFESTS["release_stock"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "release_stock", args, () => {
            const res = db
              .prepare("SELECT id, sku, qty FROM stock_reservations WHERE id = ?")
              .get(args.reservation_id) as { id: string; sku: string; qty: number } | undefined;
            if (!res) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "reservation_not_found",
                    message: `Reservation "${args.reservation_id}" not found`,
                  },
                },
              };
            }

            db.prepare(
              "UPDATE inventory_items SET available = available + ?, reserved = reserved - ? WHERE sku = ?",
            ).run(res.qty, res.qty, res.sku);
            db.prepare("DELETE FROM stock_reservations WHERE id = ?").run(res.id);

            return {
              structuredContent: {
                reservation_id: res.id,
                sku: res.sku,
                qty: res.qty,
                status: "released",
              },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "adjust_stock",
        {
          description: "Directly adjust available stock by a signed integer delta",
          inputSchema: z.object({
            sku: z.string().min(1),
            delta: z.number().int(),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": INVENTORY_MANIFESTS["adjust_stock"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "adjust_stock", args, () => {
            const item = db
              .prepare("SELECT sku, available, reserved FROM inventory_items WHERE sku = ?")
              .get(args.sku) as { sku: string; available: number; reserved: number } | undefined;
            if (!item) {
              return {
                isError: true,
                structuredContent: {
                  error: { code: "sku_not_found", message: `SKU "${args.sku}" not found` },
                },
              };
            }
            const nextAvailable = item.available + args.delta;
            if (nextAvailable < 0) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "negative_stock",
                    message: `Cannot adjust "${args.sku}" by ${args.delta}: available would drop below 0`,
                  },
                },
              };
            }
            db.prepare("UPDATE inventory_items SET available = ? WHERE sku = ?").run(
              nextAvailable,
              args.sku,
            );
            return {
              structuredContent: {
                sku: args.sku,
                available: nextAvailable,
                reserved: item.reserved,
              },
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
