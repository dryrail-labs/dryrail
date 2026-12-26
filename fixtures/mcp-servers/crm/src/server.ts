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
import { CRM_MANIFESTS } from "./manifests.js";

const SCHEMA_SQL = `
${IDEMPOTENCY_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'standard',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
`;

function seedCrmDb(db: DatabaseSync): void {
  db.exec(`
    DELETE FROM outbox;
    DELETE FROM contacts;
    DELETE FROM idempotency_records;
  `);

  db.prepare("INSERT INTO contacts (id, email, name, tier, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    "cnt_seed_1",
    "ada@example.com",
    "Ada Lovelace",
    "enterprise",
    1_700_000_000_000,
  );
}

export interface CrmFixtureOptions {
  readonly dbPath?: string;
  readonly enableTestEndpoints?: boolean;
  readonly sandboxAuth?: SandboxAuthOptions;
  readonly maxTenants?: number;
}

export function createCrmFixture(
  options: CrmFixtureOptions = {},
): FixtureAppHandle & { readonly db: DatabaseSync } {
  const pool = new TenantSandboxDbPool({
    schemaSql: SCHEMA_SQL,
    seedDb: seedCrmDb,
    ...(options.dbPath !== undefined ? { defaultDbPath: options.dbPath } : {}),
    ...(options.maxTenants !== undefined ? { maxTenants: options.maxTenants } : {}),
  });
  const defaultDb = pool.getDb(DEFAULT_FIXTURE_TENANT_ID);

  const handle = createFixtureApp({
    serviceName: "crm",
    manifests: CRM_MANIFESTS,
    ...(options.enableTestEndpoints !== undefined
      ? { enableTestEndpoints: options.enableTestEndpoints }
      : {}),
    ...(options.sandboxAuth !== undefined ? { sandboxAuth: options.sandboxAuth } : {}),
    resolveDb: (tenantId) => pool.getDb(tenantId),
    getState: (tenantId) => {
      const tenantDb = pool.getDb(tenantId);
      return {
        contacts: tenantDb.prepare("SELECT * FROM contacts ORDER BY id ASC").all(),
        outbox: tenantDb.prepare("SELECT * FROM outbox ORDER BY id ASC").all(),
      };
    },
    resetState: (tenantId) => pool.reset(tenantId),
    registerTools: (server, ctx) => {
      const db = ctx.db ?? defaultDb;
      server.registerTool(
        "create_contact",
        {
          description: "Create a CRM contact",
          inputSchema: z.object({
            email: z.string().email(),
            name: z.string().min(1),
            tier: z.string().default("standard"),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: false },
          _meta: { "x-branchwire": CRM_MANIFESTS["create_contact"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "create_contact", args, () => {
            const existing = db
              .prepare("SELECT id FROM contacts WHERE email = ?")
              .get(args.email) as { id: string } | undefined;
            if (existing) {
              return {
                isError: true,
                structuredContent: {
                  error: {
                    code: "duplicate_email",
                    message: `Contact with email "${args.email}" already exists.`,
                  },
                },
              };
            }
            const id = `cnt_${randomBytes(6).toString("hex")}`;
            const updatedAt = Date.now();
            db.prepare(
              "INSERT INTO contacts (id, email, name, tier, updated_at) VALUES (?, ?, ?, ?, ?)",
            ).run(id, args.email, args.name, args.tier, updatedAt);
            return {
              structuredContent: {
                id,
                email: args.email,
                name: args.name,
                tier: args.tier,
                updated_at: updatedAt,
              },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "get_contact",
        {
          description: "Get a CRM contact by ID",
          inputSchema: z.object({ id: z.string().min(1) }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": CRM_MANIFESTS["get_contact"] },
        },
        async ({ id }) => {
          const row = db
            .prepare("SELECT id, email, name, tier, updated_at FROM contacts WHERE id = ?")
            .get(id) as Record<string, unknown> | undefined;
          if (!row) {
            return toMcpToolResponse({
              isError: true,
              structuredContent: {
                error: { code: "contact_not_found", message: `Contact "${id}" not found` },
              },
            });
          }
          return toMcpToolResponse({ structuredContent: row });
        },
      );

      server.registerTool(
        "list_contacts",
        {
          description: "List CRM contacts with optional email or tier filter",
          inputSchema: z.object({
            email: z.string().optional(),
            tier: z.string().optional(),
          }),
          annotations: { readOnlyHint: true },
          _meta: { "x-branchwire": CRM_MANIFESTS["list_contacts"] },
        },
        async (args) => {
          const conditions: string[] = [];
          const params: string[] = [];
          if (args.email !== undefined) {
            conditions.push("email = ?");
            params.push(args.email);
          }
          if (args.tier !== undefined) {
            conditions.push("tier = ?");
            params.push(args.tier);
          }
          const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
          const items = db
            .prepare(
              `SELECT id, email, name, tier, updated_at FROM contacts ${where} ORDER BY id ASC`,
            )
            .all(...params);
          return toMcpToolResponse({ structuredContent: { items } });
        },
      );

      server.registerTool(
        "update_contact",
        {
          description: "Update fields on an existing CRM contact",
          inputSchema: z.object({
            id: z.string().min(1),
            email: z.string().email().optional(),
            name: z.string().min(1).optional(),
            tier: z.string().min(1).optional(),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": CRM_MANIFESTS["update_contact"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "update_contact", args, () => {
            const current = db
              .prepare("SELECT id, email, name, tier FROM contacts WHERE id = ?")
              .get(args.id) as
              | { id: string; email: string; name: string; tier: string }
              | undefined;
            if (!current) {
              return {
                isError: true,
                structuredContent: {
                  error: { code: "contact_not_found", message: `Contact "${args.id}" not found` },
                },
              };
            }
            const nextEmail = args.email ?? current.email;
            const nextName = args.name ?? current.name;
            const nextTier = args.tier ?? current.tier;
            const updatedAt = Date.now();
            db.prepare(
              "UPDATE contacts SET email = ?, name = ?, tier = ?, updated_at = ? WHERE id = ?",
            ).run(nextEmail, nextName, nextTier, updatedAt, args.id);
            return {
              structuredContent: {
                id: args.id,
                email: nextEmail,
                name: nextName,
                tier: nextTier,
                updated_at: updatedAt,
              },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "delete_contact",
        {
          description: "Delete a CRM contact by ID",
          inputSchema: z.object({
            id: z.string().min(1),
            idempotency_key: z.string().optional(),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": CRM_MANIFESTS["delete_contact"] },
        },
        async (args) => {
          const key = extractIdempotencyKey(ctx.headers, args.idempotency_key);
          const payload = runIdempotent(db, key, "delete_contact", args, () => {
            const res = db.prepare("DELETE FROM contacts WHERE id = ?").run(args.id);
            if (res.changes === 0) {
              return {
                isError: true,
                structuredContent: {
                  error: { code: "contact_not_found", message: `Contact "${args.id}" not found` },
                },
              };
            }
            return {
              structuredContent: { id: args.id, deleted: true },
            };
          });
          return toMcpToolResponse(payload);
        },
      );

      server.registerTool(
        "send_email",
        {
          description: "Send an external customer email (records in outbox table)",
          inputSchema: z.object({
            to: z.string().email(),
            subject: z.string().min(1),
            body: z.string().min(1),
          }),
          annotations: { destructiveHint: true },
          _meta: { "x-branchwire": CRM_MANIFESTS["send_email"] },
        },
        async (args) => {
          const id = `msg_${randomBytes(6).toString("hex")}`;
          const sentAt = Date.now();
          db.prepare(
            "INSERT INTO outbox (id, to_email, subject, body, sent_at) VALUES (?, ?, ?, ?, ?)",
          ).run(id, args.to, args.subject, args.body, sentAt);
          return toMcpToolResponse({
            structuredContent: {
              id,
              to: args.to,
              subject: args.subject,
              sent_at: sentAt,
            },
          });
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
