import { startFixtureServer } from "@branchwire/fixture-shared";
import { evaluateTemplate, ManifestRegistry } from "@dryrail/manifest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { createPaymentsFixture, PAYMENTS_MANIFESTS } from "../src/index.js";

async function withMcpClient<T>(
  url: string,
  headers: Record<string, string>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "payments-test-client", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await transport.close();
  }
}

describe("payments MCP fixture server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it("validates x-branchwire manifests and exercises all 8 tools over Stateless HTTP MCP", async () => {
    const fixture = createPaymentsFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    await withMcpClient(server.mcpUrl, {}, async (client) => {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "cancel_refund",
        "create_charge",
        "create_customer",
        "get_charge",
        "get_customer",
        "get_order",
        "refund_charge",
        "refund_order",
      ]);

      const registry = new ManifestRegistry({
        servers: { payments: { tools: PAYMENTS_MANIFESTS } },
      });
      const overlaid = registry.overlayServerTools("payments", listed.tools);
      expect(overlaid).toHaveLength(8);

      const cus = await client.callTool({
        name: "create_customer",
        arguments: { email: "grace@example.com", name: "Grace Hopper" },
      });
      const cusId = (cus.structuredContent as { id: string }).id;
      expect(cusId).toMatch(/^cus_/);

      const gotCus = await client.callTool({
        name: "get_customer",
        arguments: { id: cusId },
      });
      expect((gotCus.structuredContent as { email: string }).email).toBe("grace@example.com");

      const chargeArgs = { customer_id: cusId, amount: 4200, currency: "USD" };
      const charge = await client.callTool({
        name: "create_charge",
        arguments: chargeArgs,
      });
      const chargeId = (charge.structuredContent as { id: string }).id;
      expect((charge.structuredContent as { status: string }).status).toBe("succeeded");

      const gotCharge = await client.callTool({
        name: "get_charge",
        arguments: { id: chargeId },
      });
      expect((gotCharge.structuredContent as { status: string }).status).toBe("succeeded");

      // Contract check: evaluate create_charge.compensateWith -> refund_charge preFlightRead + refund_charge
      const chargeManifest = registry.assertShadowAllowed("payments", "create_charge").manifest;
      const refundManifest = registry.assertShadowAllowed("payments", "refund_charge").manifest;
      const compArgs = evaluateTemplate<Record<string, unknown>>(
        chargeManifest.compensateWith?.args,
        { args: chargeArgs, result: charge.structuredContent },
      );
      expect(compArgs).toEqual({ charge_id: chargeId, amount: 4200 });

      const preflightArgs = evaluateTemplate<Record<string, unknown>>(
        refundManifest.preFlightRead?.args,
        { args: compArgs },
      );
      const preflightRes = await client.callTool({
        name: refundManifest.preFlightRead?.tool ?? "get_charge",
        arguments: preflightArgs,
      });
      expect((preflightRes.structuredContent as { status: string }).status).toBe("succeeded");

      const chargeRefund = await client.callTool({
        name: "refund_charge",
        arguments: compArgs,
      });
      const chargeRefundId = (chargeRefund.structuredContent as { id: string }).id;
      expect((chargeRefund.structuredContent as { status: string }).status).toBe("pending");

      const cancelledChargeRefund = await client.callTool({
        name: "cancel_refund",
        arguments: { id: chargeRefundId },
      });
      expect((cancelledChargeRefund.structuredContent as { status: string }).status).toBe(
        "cancelled",
      );

      const refundableOrder = await client.callTool({
        name: "get_order",
        arguments: { id: "ord_refundable_1" },
      });
      expect((refundableOrder.structuredContent as { refundable: boolean }).refundable).toBe(true);

      const orderRefund = await client.callTool({
        name: "refund_order",
        arguments: { order_id: "ord_refundable_1", amount: 1000, currency: "USD" },
      });
      const orderRefundId = (orderRefund.structuredContent as { id: string }).id;
      expect((orderRefund.structuredContent as { status: string }).status).toBe("pending");

      const cancelled = await client.callTool({
        name: "cancel_refund",
        arguments: { id: orderRefundId },
      });
      expect((cancelled.structuredContent as { status: string }).status).toBe("cancelled");

      const badRefund = await client.callTool({
        name: "refund_order",
        arguments: { order_id: "ord_nonrefundable_1", amount: 500, currency: "USD" },
      });
      expect(badRefund.isError).toBe(true);
    });
  });

  it("enforces Idempotency-Key deduplication (single DB row) and conflict detection", async () => {
    const fixture = createPaymentsFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const first = await withMcpClient(
      server.mcpUrl,
      { "Idempotency-Key": "idem-cus-1" },
      (client) =>
        client.callTool({
          name: "create_customer",
          arguments: { email: "linus@example.com", name: "Linus" },
        }),
    );

    const second = await withMcpClient(
      server.mcpUrl,
      { "Idempotency-Key": "idem-cus-1" },
      (client) =>
        client.callTool({
          name: "create_customer",
          arguments: { email: "linus@example.com", name: "Linus" },
        }),
    );

    expect(second.structuredContent).toEqual(first.structuredContent);

    const stateRes = await fetch(`${server.url}/__state`);
    const state = (await stateRes.json()) as { customers: Array<{ email: string }> };
    // 1 seeded customer + 1 newly created (not 2)
    expect(state.customers).toHaveLength(2);

    // Reusing the same Idempotency-Key with different arguments must error
    const conflict = await withMcpClient(
      server.mcpUrl,
      { "Idempotency-Key": "idem-cus-1" },
      (client) =>
        client.callTool({
          name: "create_customer",
          arguments: { email: "other@example.com", name: "Other" },
        }),
    );
    expect(conflict.isError).toBe(true);
  });

  it("supports fault injection via x-fixture-fail headers and /__fault failOnNthCall", async () => {
    const fixture = createPaymentsFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    // Header-triggered card_declined
    const declined = await withMcpClient(
      server.mcpUrl,
      { "x-fixture-fail": "card_declined" },
      (client) =>
        client.callTool({
          name: "create_charge",
          arguments: { customer_id: "cus_seed_1", amount: 500, currency: "USD" },
        }),
    );
    expect(declined.isError).toBe(true);
    expect((declined.structuredContent as { error: { code: string } }).error.code).toBe(
      "card_declined",
    );

    // Header-triggered HTTP 500
    const res500 = await fetch(server.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fixture-fail": "500",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_charge", arguments: {} },
      }),
    });
    expect(res500.status).toBe(500);

    // Header-triggered timeout (504)
    const resTimeout = await fetch(server.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-fixture-fail": "timeout",
        "x-fixture-timeout-ms": "15",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "create_charge", arguments: {} },
      }),
    });
    expect(resTimeout.status).toBe(504);

    // Endpoint-armed failOnNthCall=3 on create_charge
    await fetch(`${server.url}/__fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "card_declined", tool: "create_charge", failOnNthCall: 3 }),
    });

    await withMcpClient(server.mcpUrl, {}, async (client) => {
      const c1 = await client.callTool({
        name: "create_charge",
        arguments: { customer_id: "cus_seed_1", amount: 100, currency: "USD" },
      });
      const c2 = await client.callTool({
        name: "create_charge",
        arguments: { customer_id: "cus_seed_1", amount: 100, currency: "USD" },
      });
      const c3 = await client.callTool({
        name: "create_charge",
        arguments: { customer_id: "cus_seed_1", amount: 100, currency: "USD" },
      });
      expect(c1.isError).not.toBe(true);
      expect(c2.isError).not.toBe(true);
      expect(c3.isError).toBe(true);
    });
  });

  it("hides test-only endpoints when enableTestEndpoints is false", async () => {
    const fixture = createPaymentsFixture({ enableTestEndpoints: false });
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const stateRes = await fetch(`${server.url}/__state`);
    expect(stateRes.status).toBe(404);
    const faultRes = await fetch(`${server.url}/__fault`, { method: "POST" });
    expect(faultRes.status).toBe(404);
  });
});
