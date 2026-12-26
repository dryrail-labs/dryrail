import { startFixtureServer } from "@branchwire/fixture-shared";
import { ManifestRegistry } from "@dryrail/manifest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { createInventoryFixture, INVENTORY_MANIFESTS } from "../src/index.js";

async function withMcpClient<T>(
  url: string,
  headers: Record<string, string>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "inventory-test-client", version: "0.1.0" });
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

describe("inventory MCP fixture server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it("validates manifests, reserves and releases stock back to exact initial state", async () => {
    const fixture = createInventoryFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const initialState = await (await fetch(`${server.url}/__state`)).json();

    await withMcpClient(server.mcpUrl, {}, async (client) => {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "adjust_stock",
        "get_stock",
        "release_stock",
        "reserve_stock",
      ]);

      const registry = new ManifestRegistry({
        servers: { inventory: { tools: INVENTORY_MANIFESTS } },
      });
      expect(registry.overlayServerTools("inventory", listed.tools)).toHaveLength(4);

      const stock = await client.callTool({
        name: "get_stock",
        arguments: { sku: "SKU-WIDGET-1" },
      });
      expect((stock.structuredContent as { available: number }).available).toBe(10);

      const reservation = await client.callTool({
        name: "reserve_stock",
        arguments: { sku: "SKU-WIDGET-1", qty: 3, order_ref: "ord_1" },
      });
      const resId = (reservation.structuredContent as { id: string }).id;
      expect((reservation.structuredContent as { status: string }).status).toBe("reserved");

      const midStock = await client.callTool({
        name: "get_stock",
        arguments: { sku: "SKU-WIDGET-1" },
      });
      expect(midStock.structuredContent).toMatchObject({ available: 7, reserved: 3 });

      const released = await client.callTool({
        name: "release_stock",
        arguments: { reservation_id: resId },
      });
      expect((released.structuredContent as { status: string }).status).toBe("released");

      // adjust_stock works and rejects negative totals
      const adjusted = await client.callTool({
        name: "adjust_stock",
        arguments: { sku: "SKU-LIMITED-1", delta: 2 },
      });
      expect((adjusted.structuredContent as { available: number }).available).toBe(3);

      await client.callTool({
        name: "adjust_stock",
        arguments: { sku: "SKU-LIMITED-1", delta: -2 },
      });

      const overAdjust = await client.callTool({
        name: "adjust_stock",
        arguments: { sku: "SKU-OUT-1", delta: -1 },
      });
      expect(overAdjust.isError).toBe(true);
    });

    const finalState = await (await fetch(`${server.url}/__state`)).json();
    expect(finalState).toEqual(initialState);
  });

  it("enforces Idempotency-Key and out_of_stock fault injection", async () => {
    const fixture = createInventoryFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const r1 = await withMcpClient(server.mcpUrl, { "Idempotency-Key": "res-idem-1" }, (client) =>
      client.callTool({
        name: "reserve_stock",
        arguments: { sku: "SKU-WIDGET-1", qty: 4 },
      }),
    );
    const r2 = await withMcpClient(server.mcpUrl, { "Idempotency-Key": "res-idem-1" }, (client) =>
      client.callTool({
        name: "reserve_stock",
        arguments: { sku: "SKU-WIDGET-1", qty: 4 },
      }),
    );
    expect(r2.structuredContent).toEqual(r1.structuredContent);

    const state = (await (await fetch(`${server.url}/__state`)).json()) as {
      items: Array<{ sku: string; available: number; reserved: number }>;
      reservations: unknown[];
    };
    expect(state.reservations).toHaveLength(1);
    expect(state.items.find((i) => i.sku === "SKU-WIDGET-1")?.available).toBe(6);

    const faulted = await withMcpClient(
      server.mcpUrl,
      { "x-fixture-fail": "out_of_stock" },
      (client) =>
        client.callTool({
          name: "reserve_stock",
          arguments: { sku: "SKU-WIDGET-1", qty: 1 },
        }),
    );
    expect(faulted.isError).toBe(true);
    expect((faulted.structuredContent as { error: { code: string } }).error.code).toBe(
      "out_of_stock",
    );
  });
});
