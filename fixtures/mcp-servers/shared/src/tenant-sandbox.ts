import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openFixtureDb } from "./sqlite-helper.js";

export const SANDBOX_TENANT_HEADER = "x-dryrail-sandbox-tenant";
export const SANDBOX_SIGNATURE_HEADER = "x-dryrail-sandbox-signature";
export const LEGACY_SANDBOX_TENANT_HEADER = "x-branchwire-sandbox-tenant";
export const LEGACY_SANDBOX_SIGNATURE_HEADER = "x-branchwire-sandbox-signature";
export const DEFAULT_FIXTURE_TENANT_ID = "tenant_default";

const TENANT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export class SandboxAuthError extends Error {
  readonly statusCode: 401;
  constructor(message: string) {
    super(message);
    this.name = "SandboxAuthError";
    this.statusCode = 401;
  }
}

export interface SandboxAuthOptions {
  readonly secret?: string;
  readonly requireSignedTenant?: boolean;
}

/**
 * Computes an HMAC-SHA256 signature binding `tenantId` to the sandbox shared secret.
 */
export function signSandboxTenant(tenantId: string, secret: string): string {
  return createHmac("sha256", secret).update(`sandbox:${tenantId}`, "utf8").digest("hex");
}

/**
 * Builds signed sandbox headers for a tenant (`X-BranchWire-Sandbox-Tenant` + HMAC signature).
 */
export function buildSandboxTenantHeaders(
  tenantId: string,
  secret: string,
): Record<string, string> {
  return {
    [SANDBOX_TENANT_HEADER]: tenantId,
    [SANDBOX_SIGNATURE_HEADER]: signSandboxTenant(tenantId, secret),
  };
}

/**
 * Resolves and cryptographically verifies the tenant ID from incoming sandbox headers.
 * Never trusts an unsigned `X-BranchWire-Sandbox-Tenant` header (Rule P2).
 */
export function verifySandboxTenantHeaders(
  headers: Headers,
  options: SandboxAuthOptions = {},
): string {
  const secret =
    options.secret ??
    process.env["DRYRAIL_SANDBOX_SECRET"] ??
    process.env["BRANCHWIRE_SANDBOX_SECRET"];
  const requireSigned =
    options.requireSignedTenant ??
    (process.env["DRYRAIL_REQUIRE_SIGNED_SANDBOX"] ??
      process.env["BRANCHWIRE_REQUIRE_SIGNED_SANDBOX"]) === "1";

  const rawTenant = (
    headers.get(SANDBOX_TENANT_HEADER) ?? headers.get(LEGACY_SANDBOX_TENANT_HEADER)
  )?.trim();
  const rawSig = (
    headers.get(SANDBOX_SIGNATURE_HEADER) ?? headers.get(LEGACY_SANDBOX_SIGNATURE_HEADER)
  )?.trim();

  if (rawTenant === undefined || rawTenant.length === 0) {
    if (requireSigned) {
      throw new SandboxAuthError("Missing required X-DryRail-Sandbox-Tenant header.");
    }
    return DEFAULT_FIXTURE_TENANT_ID;
  }

  if (!TENANT_ID_PATTERN.test(rawTenant)) {
    throw new SandboxAuthError("Malformed X-DryRail-Sandbox-Tenant header.");
  }

  if (secret === undefined || secret.trim().length === 0) {
    throw new SandboxAuthError(
      "X-DryRail-Sandbox-Tenant header rejected because sandbox signing secret is not configured.",
    );
  }

  if (rawSig === undefined || rawSig.length === 0) {
    throw new SandboxAuthError("Missing X-DryRail-Sandbox-Signature header.");
  }

  const expectedHex = signSandboxTenant(rawTenant, secret);
  const actualBuf = Buffer.from(rawSig, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new SandboxAuthError("Invalid X-DryRail-Sandbox-Signature header.");
  }

  return rawTenant;
}

export interface TenantSandboxDbPoolOptions {
  readonly schemaSql: string;
  readonly seedDb: (db: DatabaseSync) => void;
  readonly defaultDbPath?: string;
  readonly maxTenants?: number;
}

/**
 * Manages isolated per-tenant SQLite databases with bounded LRU eviction and automatic seeding.
 */
export class TenantSandboxDbPool {
  private readonly schemaSql: string;
  private readonly seedDb: (db: DatabaseSync) => void;
  private readonly defaultDbPath: string;
  private readonly maxTenants: number;
  private readonly dbs = new Map<string, DatabaseSync>();

  constructor(options: TenantSandboxDbPoolOptions) {
    this.schemaSql = options.schemaSql;
    this.seedDb = options.seedDb;
    this.defaultDbPath = options.defaultDbPath ?? ":memory:";
    this.maxTenants = Math.max(2, options.maxTenants ?? 256);
    // Pre-initialize default tenant DB for synchronous local/test consumers.
    this.getDb(DEFAULT_FIXTURE_TENANT_ID);
  }

  getDb(tenantId: string): DatabaseSync {
    const existing = this.dbs.get(tenantId);
    if (existing !== undefined) {
      // Refresh LRU position
      this.dbs.delete(tenantId);
      this.dbs.set(tenantId, existing);
      return existing;
    }

    const dbPath = tenantId === DEFAULT_FIXTURE_TENANT_ID ? this.defaultDbPath : ":memory:";
    const db = openFixtureDb(dbPath);
    db.exec(this.schemaSql);
    this.seedDb(db);
    this.dbs.set(tenantId, db);

    while (this.dbs.size > this.maxTenants) {
      let evictKey: string | undefined;
      for (const candidateKey of this.dbs.keys()) {
        if (candidateKey !== DEFAULT_FIXTURE_TENANT_ID) {
          evictKey = candidateKey;
          break;
        }
      }
      if (evictKey === undefined) {
        break;
      }
      const evicted = this.dbs.get(evictKey);
      this.dbs.delete(evictKey);
      evicted?.close();
    }

    return db;
  }

  reset(tenantId: string): void {
    const db = this.getDb(tenantId);
    this.seedDb(db);
  }

  close(): void {
    for (const db of this.dbs.values()) {
      try {
        db.close();
      } catch {
        // Ignore double-close on shutdown
      }
    }
    this.dbs.clear();
  }
}
