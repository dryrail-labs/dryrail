import { startFixtureServer } from "@branchwire/fixture-shared";
import { ManifestRegistry } from "@dryrail/manifest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { CRM_MANIFESTS, createCrmFixture } from "../src/index.js";

async function withMcpClient<T>(
  url: string,
  headers: Record<string, string>,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: "crm-test-client", version: "0.1.0" });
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

describe("crm MCP fixture server", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  it("validates manifests, runs CRUD + outbox, and restores initial state when compensated", async () => {
    const fixture = createCrmFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const initialState = await (await fetch(`${server.url}/__state`)).json();

    await withMcpClient(server.mcpUrl, {}, async (client) => {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "create_contact",
        "delete_contact",
        "get_contact",
        "list_contacts",
        "send_email",
        "update_contact",
      ]);

      const registry = new ManifestRegistry({
        servers: { crm: { tools: CRM_MANIFESTS } },
      });
      expect(registry.overlayServerTools("crm", listed.tools)).toHaveLength(6);
      const sendEmailClass = registry.assertShadowAllowed("crm", "send_email");
      expect(sendEmailClass.effectiveEffect).toBe("write_irreversible");
      expect(sendEmailClass.manifest.operation).toBe("action");
      expect(sendEmailClass.manifest.idempotency).toEqual({ strategy: "none" });

      const created = await client.callTool({
        name: "create_contact",
        arguments: { email: "margaret@example.com", name: "Margaret Hamilton", tier: "vip" },
      });
      const cntId = (created.structuredContent as { id: string }).id;

      const updated = await client.callTool({
        name: "update_contact",
        arguments: { id: cntId, name: "M. Hamilton" },
      });
      expect((updated.structuredContent as { name: string }).name).toBe("M. Hamilton");

      const got = await client.callTool({
        name: "get_contact",
        arguments: { id: cntId },
      });
      expect((got.structuredContent as { tier: string }).tier).toBe("vip");

      const filtered = await client.callTool({
        name: "list_contacts",
        arguments: { tier: "vip" },
      });
      expect((filtered.structuredContent as { items: unknown[] }).items).toHaveLength(1);

      const deleted = await client.callTool({
        name: "delete_contact",
        arguments: { id: cntId },
      });
      expect((deleted.structuredContent as { deleted: boolean }).deleted).toBe(true);
    });

    const stateAfterCompensation = await (await fetch(`${server.url}/__state`)).json();
    expect(stateAfterCompensation).toEqual(initialState);

    // send_email writes to outbox table
    await withMcpClient(server.mcpUrl, {}, async (client) => {
      const sent = await client.callTool({
        name: "send_email",
        arguments: {
          to: "ada@example.com",
          subject: "Refund confirmation",
          body: "Your refund is pending.",
        },
      });
      expect((sent.structuredContent as { id: string }).id).toMatch(/^msg_/);
    });

    const stateWithEmail = (await (await fetch(`${server.url}/__state`)).json()) as {
      outbox: Array<{ to_email: string }>;
    };
    expect(stateWithEmail.outbox).toHaveLength(1);
    expect(stateWithEmail.outbox[0]?.to_email).toBe("ada@example.com");
  });

  it("enforces Idempotency-Key deduplication on create_contact", async () => {
    const fixture = createCrmFixture();
    const server = await startFixtureServer(fixture, { port: 0 });
    closers.push(server.close);

    const c1 = await withMcpClient(server.mcpUrl, { "Idempotency-Key": "cnt-idem-1" }, (client) =>
      client.callTool({
        name: "create_contact",
        arguments: { email: "katherine@example.com", name: "Katherine Johnson" },
      }),
    );
    const c2 = await withMcpClient(server.mcpUrl, { "Idempotency-Key": "cnt-idem-1" }, (client) =>
      client.callTool({
        name: "create_contact",
        arguments: { email: "katherine@example.com", name: "Katherine Johnson" },
      }),
    );
    expect(c2.structuredContent).toEqual(c1.structuredContent);

    const state = (await (await fetch(`${server.url}/__state`)).json()) as {
      contacts: unknown[];
    };
    expect(state.contacts).toHaveLength(2);
  });
});
