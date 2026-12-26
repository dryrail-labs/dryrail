import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BranchWireClient, BranchWireSdkError, buildMcpHeaders } from "../src/index.js";

describe("@dryrail/sdk", () => {
  it("builds MCP headers deterministically for any branchId, mode, and server", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.constantFrom("shadow" as const, "commit" as const, "passthrough" as const),
        fc.string({ minLength: 1, maxLength: 24 }),
        (branchId, mode, server) => {
          const headers = buildMcpHeaders({ branchId, mode, server, apiKey: "bw_test_key" });
          expect(headers["x-dryrail-branch"]).toBe(branchId);
          expect(headers["x-dryrail-mode"]).toBe(mode);
          expect(headers["x-dryrail-server"]).toBe(server);
          expect(headers["authorization"]).toBe("Bearer bw_test_key");
        },
      ),
    );
  });

  it("rejects empty baseUrl fail-closed", () => {
    expect(() => new BranchWireClient({ baseUrl: "   " })).toThrow(BranchWireSdkError);
  });

  it("maps gateway BW_* error responses into BranchWireSdkError", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "BW_APPROVAL_HASH_MISMATCH",
            message: "Plan hash changed",
            requestId: "req_123",
            details: { planId: "plan_1" },
          },
        }),
        { status: 409, headers: { "content-type": "application/json" } },
      );

    const client = new BranchWireClient({
      baseUrl: "http://127.0.0.1:8787/",
      apiKey: "bw_op_key",
      fetchFn: fakeFetch,
    });

    await expect(
      client.approvePlan("plan_1", { expectedPlanHash: "sha256:abc" }),
    ).rejects.toMatchObject({
      name: "BranchWireSdkError",
      code: "BW_APPROVAL_HASH_MISMATCH",
      statusCode: 409,
      requestId: "req_123",
    });
  });

  it("streams and parses SSE events from /branches/:id/commit/events", async () => {
    const ssePayload = [
      ": keepalive\n\n",
      'event: step_event\ndata: {"type":"step_event","branchId":"b1","event":{"runId":"r1","stepId":"s1","phase":"started","idempotencyKey":"k1","realId":null,"error":null,"createdAt":1000}}\n\n',
      'event: run_finalized\ndata: {"type":"run_finalized","branchId":"b1","runId":"r1","planId":"p1","status":"committed","branchStatus":"committed","committed":true,"executedStepCount":1,"compensatedStepCount":0,"failureSummary":null,"finishedAt":1010}\n\n',
    ].join("");

    const fakeFetch: typeof fetch = async () =>
      new Response(ssePayload, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });

    const client = new BranchWireClient({
      baseUrl: "http://127.0.0.1:8787",
      apiKey: "bw_op_key",
      fetchFn: fakeFetch,
    });

    const events: unknown[] = [];
    await client.streamCommitEvents("b1", (ev) => {
      events.push(ev);
    });

    expect(events).toHaveLength(2);
    expect((events[0] as { type: string }).type).toBe("step_event");
    expect((events[1] as { type: string; committed: boolean }).committed).toBe(true);
  });

  it("exercises branch lifecycle, diff, policy, commit, and error-handling endpoints", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/branches/b1/diff?format=markdown")) {
        return new Response("# Plan Diff", {
          status: 200,
          headers: { "content-type": "text/markdown" },
        });
      }
      if (url.endsWith("/branches/b_empty")) {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/branches/b_bad_json")) {
        return new Response("{invalid", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("b_http_err")) {
        return new Response("gateway unavailable", { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = new BranchWireClient({
      baseUrl: "http://127.0.0.1:8787",
      apiKey: "bw_op_key",
      fetchFn: fakeFetch,
    });

    await client.healthz();
    await client.createBranch({ id: "b1" });
    await client.listBranches({ status: "open", parentId: "p0" });
    await client.getBranch("b1");
    await client.forkBranch("b1", { id: "b2" });
    await client.inspectBranch("b1");
    await client.sealBranch("b1");
    await client.getBranchDiff("b1");
    await client.evaluatePlan("p1", { originalRequest: "req" });
    await client.selectBestOfN({ originalRequest: "req", planIds: ["p1", "p2"] });
    await client.rejectPlan("p1", { expectedPlanHash: "h1", reason: "no" });
    await client.getPlanDecisions("p1");
    await client.commitBranch("b1", { approvalToken: "tok" });
    await client.getCommitStatus("b1");
    await client.simulateStep3Failure();
    await client.discardBranch("b_empty");

    await expect(client.getBranch("b_bad_json")).rejects.toMatchObject({
      code: "BW_SDK_PARSE_ERROR",
    });
    await expect(client.getBranch("b_http_err")).rejects.toMatchObject({
      code: "BW_SDK_HTTP_ERROR",
    });
    await expect(client.streamCommitEvents("b_http_err", () => {})).rejects.toMatchObject({
      code: "BW_SDK_HTTP_ERROR",
    });

    const netFailClient = new BranchWireClient({
      baseUrl: "http://127.0.0.1:8787",
      fetchFn: async () => {
        throw new Error("socket hangup");
      },
    });
    await expect(netFailClient.listBranches()).rejects.toMatchObject({
      code: "BW_SDK_NETWORK_ERROR",
    });
    await expect(netFailClient.streamCommitEvents("b1", () => {})).rejects.toMatchObject({
      code: "BW_SDK_NETWORK_ERROR",
    });
    expect(calls.length).toBeGreaterThan(10);
  });

  it("supports signup, upstreams, keys, usage endpoints, and typed 429 Retry-After errors (F20)", async () => {
    const recorded: Array<{ method: string; url: string; headers: Headers }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      recorded.push({ method: init?.method ?? "GET", url, headers });

      if (url.endsWith("/v1/tenants/signup")) {
        return new Response(
          JSON.stringify({
            tenant: {
              id: "tenant_1",
              name: "Acme",
              tier: "free",
              suspended: false,
              createdAt: 1,
              updatedAt: 1,
            },
            quotas: {
              tenantId: "tenant_1",
              maxBranchesPerDay: 50,
              maxUpstreams: 3,
              maxShadowEntriesPerBranch: 200,
              maxConcurrentSagas: 2,
              updatedAt: 1,
            },
            operatorKey: {
              id: "k_op",
              tenantId: "tenant_1",
              name: "default-operator",
              keyPrefix: "bw_sbx_op_1",
              scopes: ["*"],
              createdAt: 1,
              lastUsedAt: null,
              expiresAt: null,
              revokedAt: null,
              key: "bw_sbx_op_secret",
            },
            agentKey: {
              id: "k_ag",
              tenantId: "tenant_1",
              name: "default-agent",
              keyPrefix: "bw_sbx_ag_1",
              scopes: ["mcp:call"],
              createdAt: 1,
              lastUsedAt: null,
              expiresAt: null,
              revokedAt: null,
              key: "bw_sbx_ag_secret",
            },
            sandboxUpstreams: [],
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/upstreams")) {
        return new Response(JSON.stringify({ upstreams: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.endsWith("/v1/upstreams/stripe/test")) {
        return new Response(
          JSON.stringify({
            ok: true,
            tenantId: "tenant_1",
            serverId: "stripe",
            url: "https://mcp.stripe.com/mcp",
            latencyMs: 12,
            toolCount: 0,
            tools: [],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/upstreams/stripe") && (init?.method ?? "GET") === "DELETE") {
        return new Response(JSON.stringify({ deleted: true, serverId: "stripe" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.endsWith("/v1/upstreams/stripe")) {
        return new Response(
          JSON.stringify({
            id: "u1",
            tenantId: "tenant_1",
            serverId: "stripe",
            url: "https://mcp.stripe.com/mcp",
            hasAuthHeaders: true,
            headerNames: ["authorization"],
            keyVersion: 1,
            allowPrivateNetwork: false,
            isSandbox: false,
            createdAt: 1,
            updatedAt: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/keys") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ keys: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.endsWith("/v1/keys") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "k2",
            tenantId: "tenant_1",
            name: "ci",
            keyPrefix: "bw_key_1",
            scopes: ["branches:read"],
            createdAt: 1,
            lastUsedAt: null,
            expiresAt: null,
            revokedAt: null,
            key: "bw_key_secret",
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );
      }

      if (url.endsWith("/v1/keys/k2")) {
        return new Response(JSON.stringify({ revoked: true, id: "k2", revokedAt: 2 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url.endsWith("/v1/usage")) {
        return new Response(
          JSON.stringify({
            error: { code: "BW_RATE_LIMITED", message: "Too many requests" },
          }),
          {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "7" },
          },
        );
      }

      return new Response("{}", { status: 200 });
    };

    const client = new BranchWireClient({
      baseUrl: "http://127.0.0.1:8787",
      apiKey: "bw_op_key",
      fetchFn: fakeFetch,
    });

    const signup = await client.signup({ name: "Acme" }, { signupSecret: "sec_123" });
    expect(signup.tenant.id).toBe("tenant_1");
    expect(recorded[0]?.headers.get("x-dryrail-signup-secret")).toBe("sec_123");

    expect(await client.upstreams.list()).toEqual([]);
    await client.upstreams.register({
      serverId: "stripe",
      url: "https://mcp.stripe.com/mcp",
    });
    await client.upstreams.update("stripe", { url: "https://mcp.stripe.com/mcp" });
    expect((await client.upstreams.test("stripe")).ok).toBe(true);
    expect((await client.upstreams.delete("stripe")).deleted).toBe(true);

    expect(await client.keys.list()).toEqual([]);
    expect((await client.keys.create({ name: "ci" })).key).toBe("bw_key_secret");
    expect((await client.keys.revoke("k2")).revoked).toBe(true);

    let rateErr: unknown;
    try {
      await client.usage.get();
    } catch (err) {
      rateErr = err;
    }
    expect(rateErr).toBeInstanceOf(BranchWireSdkError);
    expect((rateErr as BranchWireSdkError).isRateLimited()).toBe(true);
    expect((rateErr as BranchWireSdkError).retryAfterSeconds).toBe(7);
  });

  it("builds branch-scoped MCP URLs and validates branchId fail-closed", () => {
    const client = new BranchWireClient({
      baseUrl: "https://gateway.dryrail.com///",
      apiKey: "bw_agent_key",
    });

    expect(client.getBranchMcpUrl("br_123")).toBe("https://gateway.dryrail.com/b/br_123/mcp");
    expect(client.getBranchMcpUrl("br_123", "payments")).toBe(
      "https://gateway.dryrail.com/b/br_123/mcp/payments",
    );
    expect(() => client.getBranchMcpUrl("   ")).toThrow(BranchWireSdkError);
    expect(() => client.getBranchMcpUrl("br/123")).toThrow(BranchWireSdkError);
    expect(() => client.getBranchMcpUrl("br_123", "pay/ments")).toThrow(BranchWireSdkError);
  });
});
