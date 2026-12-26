import type { DatabaseSync } from "node:sqlite";
import type { BranchWireManifestV1Input } from "@dryrail/manifest";
import { ManifestRegistry } from "@dryrail/manifest";
import { serve } from "@hono/node-server";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { FaultInjector, type FaultMode, type FaultRule } from "./fault-injector.js";
import type { ToolResultPayload } from "./idempotency.js";
import {
  DEFAULT_FIXTURE_TENANT_ID,
  SandboxAuthError,
  type SandboxAuthOptions,
  verifySandboxTenantHeaders,
} from "./tenant-sandbox.js";

export interface FixtureToolContext {
  readonly headers: Headers;
  readonly activeFault: FaultRule | null;
  readonly tenantId: string;
  readonly db: DatabaseSync | undefined;
}

export interface FixtureServerSpec {
  readonly serviceName: string;
  readonly version?: string;
  readonly registerTools: (server: McpServer, ctx: FixtureToolContext) => void;
  readonly getState: (tenantId: string) => Record<string, unknown>;
  readonly resetState: (tenantId: string) => void;
  readonly resolveDb?: (tenantId: string) => DatabaseSync;
  readonly sandboxAuth?: SandboxAuthOptions;
  readonly manifests: Record<string, BranchWireManifestV1Input>;
  readonly enableTestEndpoints?: boolean;
}

export interface FixtureAppHandle {
  readonly app: Hono;
  readonly faultInjector: FaultInjector;
  readonly registry: ManifestRegistry;
  readonly close: () => Promise<void>;
}

export function toMcpToolResponse(payload: ToolResultPayload) {
  return {
    ...(payload.isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(payload.structuredContent) }],
    structuredContent: payload.structuredContent,
  };
}

function isTestEndpointsAllowed(explicitFlag?: boolean): boolean {
  if (explicitFlag !== undefined) {
    return explicitFlag;
  }
  return (
    process.env["NODE_ENV"] !== "production" ||
    process.env["BRANCHWIRE_ENABLE_TEST_ENDPOINTS"] === "1"
  );
}

/**
 * Creates a Stateless MCP (2026-07-28) Hono application with fault injection and test state endpoints.
 */
export function createFixtureApp(spec: FixtureServerSpec): FixtureAppHandle {
  const app = new Hono();
  const faultInjector = new FaultInjector();
  const registry = new ManifestRegistry({
    servers: {
      [spec.serviceName]: {
        tools: spec.manifests,
      },
    },
  });

  // Per-request active fault and verified tenant stash keyed by Request reference
  const requestFaults = new WeakMap<Request, FaultRule | null>();
  const requestTenants = new WeakMap<Request, string>();

  const mcpHandler = createMcpHandler(
    (ctx) => {
      const server = new McpServer({
        name: `branchwire-fixture-${spec.serviceName}`,
        version: spec.version ?? "0.1.0",
      });
      const headers = ctx.requestInfo?.headers ?? new Headers();
      const activeFault =
        ctx.requestInfo !== undefined ? (requestFaults.get(ctx.requestInfo) ?? null) : null;
      const tenantId =
        ctx.requestInfo !== undefined
          ? (requestTenants.get(ctx.requestInfo) ?? DEFAULT_FIXTURE_TENANT_ID)
          : DEFAULT_FIXTURE_TENANT_ID;
      const db = spec.resolveDb?.(tenantId);
      spec.registerTools(server, { headers, activeFault, tenantId, db });
      return server;
    },
    {
      legacy: "stateless",
      responseMode: "json",
    },
  );

  app.get("/healthz", (c) => c.json({ ok: true, service: spec.serviceName, era: "2026-07-28" }));

  app.all("/mcp", async (c) => {
    const rawReq = c.req.raw;
    let tenantId: string;
    try {
      tenantId = verifySandboxTenantHeaders(rawReq.headers, spec.sandboxAuth);
    } catch (err) {
      const msg = err instanceof SandboxAuthError ? err.message : "Unauthorized sandbox tenant.";
      return c.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: msg } }, 401);
    }
    requestTenants.set(rawReq, tenantId);
    let parsedBody: unknown;
    let method: string | undefined = rawReq.headers.get("mcp-method") ?? undefined;
    let toolName: string | undefined = rawReq.headers.get("mcp-name") ?? undefined;

    if (rawReq.method === "POST") {
      const text = await rawReq.clone().text();
      if (text.length > 0) {
        try {
          parsedBody = JSON.parse(text) as unknown;
          if (parsedBody !== null && typeof parsedBody === "object") {
            const rpc = parsedBody as Record<string, unknown>;
            if (typeof rpc["method"] === "string") {
              method = rpc["method"];
            }
            if (
              method === "tools/call" &&
              rpc["params"] !== null &&
              typeof rpc["params"] === "object"
            ) {
              const nameVal = (rpc["params"] as Record<string, unknown>)["name"];
              if (typeof nameVal === "string") {
                toolName = nameVal;
              }
            }
          }
        } catch {
          return c.json(
            { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
            400,
          );
        }
      }
    }

    if (method === "tools/call") {
      const fault = faultInjector.evaluate(toolName, rawReq.headers);
      if (fault !== null) {
        if (fault.mode === "timeout") {
          const delay = fault.timeoutMs ?? 50;
          await new Promise((resolve) => setTimeout(resolve, delay));
          return c.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32001, message: `Injected timeout after ${delay}ms` },
            },
            504,
          );
        }
        if (fault.mode === "500") {
          return c.json(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32603, message: "Injected HTTP 500 internal error" },
            },
            500,
          );
        }
      }
      requestFaults.set(rawReq, fault);
    }

    // Reconstruct a fresh Request if we consumed rawReq.text() above so createMcpHandler receives parsedBody cleanly.
    return mcpHandler.fetch(rawReq, { parsedBody });
  });

  if (isTestEndpointsAllowed(spec.enableTestEndpoints)) {
    const resolveTestTenantId = (c: {
      req: { query: (k: string) => string | undefined; raw: Request };
    }) => {
      const qTenant = c.req.query("tenantId")?.trim();
      if (qTenant && qTenant.length > 0) {
        return qTenant;
      }
      if (
        c.req.raw.headers.has("x-dryrail-sandbox-tenant") ||
        c.req.raw.headers.has("x-branchwire-sandbox-tenant")
      ) {
        return verifySandboxTenantHeaders(c.req.raw.headers, spec.sandboxAuth);
      }
      return DEFAULT_FIXTURE_TENANT_ID;
    };

    app.get("/__state", (c) => {
      try {
        const tenantId = resolveTestTenantId(c);
        return c.json(spec.getState(tenantId));
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Unauthorized sandbox tenant." },
          401,
        );
      }
    });

    app.post("/__reset", (c) => {
      try {
        const tenantId = resolveTestTenantId(c);
        spec.resetState(tenantId);
        faultInjector.reset();
        return c.json({ ok: true, tenantId });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : "Unauthorized sandbox tenant." },
          401,
        );
      }
    });

    app.get("/__fault", (c) => c.json(faultInjector.getState()));

    app.post("/__fault", async (c) => {
      const body = (await c.req.json()) as {
        mode?: FaultMode | null;
        tool?: string;
        failOnNthCall?: number;
        timeoutMs?: number;
      };
      if (body.mode === null || body.mode === undefined) {
        faultInjector.reset();
        return c.json({ ok: true, rule: null });
      }
      const rule: FaultRule = {
        mode: body.mode,
        tool: body.tool,
        failOnNthCall: body.failOnNthCall,
        timeoutMs: body.timeoutMs,
      };
      faultInjector.setRule(rule);
      return c.json({ ok: true, rule });
    });

    app.delete("/__fault", (c) => {
      faultInjector.reset();
      return c.json({ ok: true });
    });
  }

  return {
    app,
    faultInjector,
    registry,
    close: () => mcpHandler.close(),
  };
}

export interface RunningFixtureServer {
  readonly port: number;
  readonly url: string;
  readonly mcpUrl: string;
  readonly close: () => Promise<void>;
}

export async function startFixtureServer(
  handle: FixtureAppHandle,
  options: { readonly port: number; readonly host?: string },
): Promise<RunningFixtureServer> {
  const host = options.host ?? "127.0.0.1";
  const server = serve({
    fetch: handle.app.fetch,
    port: options.port,
    hostname: host,
  });

  await new Promise<void>((resolve) => {
    if (server.listening) {
      resolve();
      return;
    }
    server.once("listening", () => resolve());
  });

  const addr = server.address();
  const resolvedPort = typeof addr === "object" && addr !== null ? addr.port : options.port;
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  const url = `http://${connectHost}:${resolvedPort}`;

  return {
    port: resolvedPort,
    url,
    mcpUrl: `${url}/mcp`,
    close: async () => {
      await handle.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
