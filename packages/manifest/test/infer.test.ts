import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  convertOpenApiToMcpTools,
  fetchMcpToolsListStdio,
  inferManifestFromTools,
  ManifestRegistry,
  parseJsonOrYaml,
  parseStdioCommand,
  runManifestCli,
  validateManifestDocument,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bw-manifest-infer-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("dryrail-manifest infer", () => {
  it("infers conservative classifications and enforces --strict until human review", () => {
    const tools = [
      {
        name: "list_customers",
        inputSchema: { type: "object", properties: { limit: { type: "integer" } } },
        annotations: { readOnlyHint: true },
      },
      {
        name: "read_with_destructive",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: true },
      },
      {
        name: "create_contact",
        inputSchema: {
          type: "object",
          properties: { email: { type: "string" } },
          required: ["email"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          additionalProperties: false,
        },
      },
      {
        name: "delete_contact",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
          additionalProperties: false,
        },
      },
      {
        name: "send_email",
        inputSchema: {
          type: "object",
          properties: { to: { type: "string" }, subject: { type: "string" } },
          required: ["to", "subject"],
        },
      },
      {
        name: "refund_charge",
        inputSchema: {
          type: "object",
          properties: {
            charge_id: { type: "string" },
            amount: { type: "number" },
            currency: { type: "string" },
          },
          required: ["charge_id", "amount"],
        },
      },
    ];

    const inferred = inferManifestFromTools(tools, { serverId: "crm" });
    const serverTools = inferred.config.servers["crm"]?.tools;
    expect(serverTools).toBeDefined();

    expect(serverTools?.["list_customers"]?.effect).toBe("read");
    expect(serverTools?.["list_customers"]?.reviewStatus).toBe("auto_safe");

    // Never allow readOnlyHint + destructiveHint to become read
    expect(serverTools?.["read_with_destructive"]?.effect).toBe("write_irreversible");
    expect(serverTools?.["read_with_destructive"]?.reviewStatus).toBe("needs_human_review");

    // Paired create/delete produces compensatable draft, still requiring human review
    expect(serverTools?.["create_contact"]?.effect).toBe("write_compensatable");
    expect(serverTools?.["create_contact"]?.compensateWith?.tool).toBe("delete_contact");
    expect(serverTools?.["create_contact"]?.reviewStatus).toBe("needs_human_review");

    // Irreversible operations stay write_irreversible + needs_human_review
    expect(serverTools?.["send_email"]?.effect).toBe("write_irreversible");
    expect(serverTools?.["send_email"]?.reviewStatus).toBe("needs_human_review");
    expect(serverTools?.["refund_charge"]?.effect).toBe("write_irreversible");
    expect(serverTools?.["refund_charge"]?.monetary?.amountPointer).toBe("/amount");
    expect(serverTools?.["refund_charge"]?.monetary?.currencyPointer).toBe("/currency");

    // Cross-validation passes against the source tools
    const registry = new ManifestRegistry(inferred.config);
    const classified = registry.overlayServerTools("crm", tools);
    expect(classified.every((c) => !c.blockedInShadow)).toBe(true);

    // Strict conformance rejects needs_human_review until approved
    const strictBefore = validateManifestDocument(inferred.config, { strict: true });
    expect(strictBefore.ok).toBe(false);
    expect(strictBefore.issues.some((i) => i.path.endsWith("/reviewStatus"))).toBe(true);

    const approvedConfig = structuredClone(inferred.config);
    const approvedTools = approvedConfig.servers["crm"]?.tools ?? {};
    for (const manifest of Object.values(approvedTools)) {
      if (manifest.reviewStatus === "needs_human_review") {
        manifest.reviewStatus = "approved";
      }
    }
    const strictAfter = validateManifestDocument(approvedConfig, { strict: true });
    expect(strictAfter.ok).toBe(true);
  });

  it("supports HTTP MCP mode with --header without leaking secret header values", async () => {
    const secretToken = "sk_live_super_secret_token_999";
    let receivedAuth: string | undefined;

    const server = createServer((req, res) => {
      receivedAuth = req.headers["authorization"];
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [
              {
                name: "get_invoice",
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                  required: ["id"],
                },
              },
              {
                name: "create_customer",
                inputSchema: {
                  type: "object",
                  properties: { email: { type: "string" } },
                  required: ["email"],
                },
              },
              {
                name: "delete_customer",
                inputSchema: {
                  type: "object",
                  properties: { id: { type: "string" } },
                  required: ["id"],
                },
              },
            ],
          },
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const dir = makeTempDir();
    const outPath = join(dir, "branchwire.manifest.json");

    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runManifestCli(
        [
          "infer",
          `http://127.0.0.1:${String(port)}/mcp`,
          "--header",
          `Authorization: Bearer ${secretToken}`,
          "--server",
          "billing",
          "--out",
          outPath,
          "--strict",
        ],
        {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
        },
      );

      expect(receivedAuth).toBe(`Bearer ${secretToken}`);
      expect(exitCode).toBe(1); // --strict blocks because writes need human review
      const allOutput = [...stdout, ...stderr, readFileSync(outPath, "utf8")].join("\n");
      expect(allOutput).not.toContain(secretToken);

      const written = JSON.parse(readFileSync(outPath, "utf8")) as {
        servers: Record<string, { tools: Record<string, { reviewStatus?: string }> }>;
      };
      expect(written.servers["billing"]?.tools["get_invoice"]?.reviewStatus).toBe("auto_safe");
      expect(written.servers["billing"]?.tools["create_customer"]?.reviewStatus).toBe(
        "needs_human_review",
      );

      // validate --strict must fail on the generated draft file
      const valOut: string[] = [];
      const valErr: string[] = [];
      const valCode = await runManifestCli(["validate", outPath, "--strict"], {
        stdout: (line) => valOut.push(line),
        stderr: (line) => valErr.push(line),
      });
      expect(valCode).toBe(1);
      expect(valOut.join("\n")).toContain("needs_human_review");
    } finally {
      server.close();
    }
  });

  it("supports --from-file mode for offline tools/list JSON exports", async () => {
    const dir = makeTempDir();
    const toolsPath = join(dir, "tools-list.json");
    const outPath = join(dir, "out.manifest.json");
    writeFileSync(
      toolsPath,
      JSON.stringify({
        result: {
          tools: [
            {
              name: "search_issues",
              inputSchema: { type: "object", properties: { q: { type: "string" } } },
            },
            {
              name: "post_message",
              inputSchema: { type: "object", properties: { text: { type: "string" } } },
            },
          ],
        },
      }),
      "utf8",
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runManifestCli(
      ["infer", "--from-file", toolsPath, "--server", "slack", "--out", outPath],
      { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const generated = JSON.parse(readFileSync(outPath, "utf8")) as {
      servers: { slack: { tools: Record<string, { effect: string; reviewStatus: string }> } };
    };
    expect(generated.servers.slack.tools["search_issues"]?.effect).toBe("read");
    expect(generated.servers.slack.tools["post_message"]?.effect).toBe("write_irreversible");
  });

  it("supports --stdio mode against a local MCP JSON-RPC subprocess", async () => {
    const dir = makeTempDir();
    const serverScript = join(dir, "mock-stdio-mcp.mjs");
    writeFileSync(
      serverScript,
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (buf.includes("\\n")) {
    const idx = buf.indexOf("\\n");
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "get_record", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
            { name: "transfer_funds", inputSchema: { type: "object", properties: { amount: { type: "number" } }, required: ["amount"] } }
          ]
        }
      }) + "\\n");
    }
  }
});
`,
      "utf8",
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runManifestCli(
      ["infer", "--stdio", `node ${serverScript}`, "--server", "local-stdio"],
      { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const config = JSON.parse(stdout.join("\n")) as {
      servers: Record<string, { tools: Record<string, { effect: string }> }>;
    };
    expect(config.servers["local-stdio"]?.tools["get_record"]?.effect).toBe("read");
    expect(config.servers["local-stdio"]?.tools["transfer_funds"]?.effect).toBe(
      "write_irreversible",
    );
  });

  it("supports OpenAPI YAML specs with $ref resolution", async () => {
    const dir = makeTempDir();
    const specPath = join(dir, "openapi.yaml");
    writeFileSync(
      specPath,
      `openapi: "3.0.3"
info:
  title: Payments API
  version: "1.0.0"
paths:
  /customers:
    get:
      operationId: listCustomers
      summary: List customers
      responses:
        "200":
          description: OK
    post:
      operationId: createCustomer
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: "#/components/schemas/CreateCustomerInput"
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
  /customers/{id}:
    delete:
      operationId: deleteCustomer
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: Deleted
components:
  schemas:
    CreateCustomerInput:
      type: object
      required:
        - email
      properties:
        email:
          type: string
`,
      "utf8",
    );

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runManifestCli(["infer", specPath, "--server", "payments-api"], {
      stdout: (l) => stdout.push(l),
      stderr: (l) => stderr.push(l),
    });

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const parsed = JSON.parse(stdout.join("\n")) as {
      servers: {
        "payments-api": {
          tools: Record<string, { effect: string; compensateWith?: { tool: string } }>;
        };
      };
    };
    const tools = parsed.servers["payments-api"].tools;
    expect(tools["list_customers"]?.effect).toBe("read");
    expect(tools["create_customer"]?.effect).toBe("write_compensatable");
    expect(tools["create_customer"]?.compensateWith?.tool).toBe("delete_customer");
    expect(tools["delete_customer"]?.effect).toBe("write_irreversible");
  });

  it("supports camelCase and kebab-case naming for read detection and inverse pairing", () => {
    const tools = [
      {
        name: "listContacts",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "create-contact",
        inputSchema: {
          type: "object",
          properties: { email: { type: "string" } },
          required: ["email"],
        },
        outputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          additionalProperties: false,
        },
      },
      {
        name: "remove-contact",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
      {
        name: "sendEmail",
        inputSchema: {
          type: "object",
          properties: { to: { type: "string" } },
          required: ["to"],
        },
      },
    ];

    const inferred = inferManifestFromTools(tools, { serverId: "crm-mixed" });
    const serverTools = inferred.config.servers["crm-mixed"]?.tools;
    expect(serverTools?.["listContacts"]?.effect).toBe("read");
    expect(serverTools?.["create-contact"]?.effect).toBe("write_compensatable");
    expect(serverTools?.["create-contact"]?.compensateWith?.tool).toBe("remove-contact");
    expect(serverTools?.["sendEmail"]?.effect).toBe("write_irreversible");
  });

  it("handles stateful HTTP MCP initialize + Mcp-Session-Id + nextCursor pagination", async () => {
    let initializedSession = false;
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const rpc = JSON.parse(body) as {
          id?: unknown;
          method: string;
          params?: { cursor?: string };
        };
        if (rpc.method === "initialize") {
          initializedSession = true;
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess_http_123",
          });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { protocolVersion: "2026-07-28", capabilities: {} },
            }),
          );
          return;
        }
        if (rpc.method === "notifications/initialized") {
          res.writeHead(202);
          res.end();
          return;
        }
        if (req.headers["mcp-session-id"] !== "sess_http_123" || !initializedSession) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Missing MCP session" }));
          return;
        }
        const cursor = rpc.params?.cursor;
        res.writeHead(200, { "content-type": "application/json" });
        if (cursor === undefined) {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [{ name: "get_account", inputSchema: { type: "object", properties: {} } }],
                nextCursor: "page-2",
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [{ name: "delete_account", inputSchema: { type: "object", properties: {} } }],
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    try {
      const address = server.address() as AddressInfo;
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runManifestCli(
        ["infer", `http://127.0.0.1:${String(address.port)}/mcp`, "--server", "stateful"],
        {
          stdout: (l) => stdout.push(l),
          stderr: (l) => stderr.push(l),
        },
      );
      expect(code).toBe(0);
      expect(stderr).toEqual([]);
      const parsed = JSON.parse(stdout.join("\n")) as {
        servers: { stateful: { tools: Record<string, { effect: string }> } };
      };
      expect(parsed.servers.stateful.tools["get_account"]?.effect).toBe("read");
      expect(parsed.servers.stateful.tools["delete_account"]?.effect).toBe("write_irreversible");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("parses stdio commands with quotes/escapes and supports Content-Length + nextCursor stdio pagination", async () => {
    expect(parseStdioCommand('node -e "console.log(\\"hi\\")"')).toEqual({
      command: "node",
      args: ["-e", 'console.log("hi")'],
    });
    expect(parseStdioCommand("python3 '/path/with space/srv.py' --flag\\ value")).toEqual({
      command: "python3",
      args: ["/path/with space/srv.py", "--flag value"],
    });
    expect(() => parseStdioCommand("")).toThrow();
    expect(() => parseStdioCommand('node "unterminated')).toThrow();

    const childScript = [
      "let buf = '';",
      "process.stdout.write('Noisy banner\\n');",
      "const send = (obj) => {",
      "  const json = JSON.stringify(obj);",
      "  process.stdout.write('Content-Length: ' + Buffer.byteLength(json, 'utf8') + '\\r\\n\\r\\n' + json);",
      "};",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (c) => {",
      "  buf += c;",
      "  while (buf.includes('\\n')) {",
      "    const i = buf.indexOf('\\n');",
      "    const line = buf.slice(0, i).trim();",
      "    buf = buf.slice(i + 1);",
      "    if (!line) continue;",
      "    const msg = JSON.parse(line);",
      "    if (msg.method === 'initialize') {",
      "      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28' } });",
      "    } else if (msg.method === 'tools/list' && !msg.params?.cursor) {",
      "      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'get_one', inputSchema: { type: 'object', properties: {} } }], nextCursor: 'p2' } });",
      "    } else if (msg.method === 'tools/list' && msg.params?.cursor === 'p2') {",
      "      send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'create_two', inputSchema: { type: 'object', properties: {} } }] } });",
      "    }",
      "  }",
      "});",
    ].join(" ");

    const tools = await fetchMcpToolsListStdio(`node -e ${JSON.stringify(childScript)}`, {
      timeoutMs: 5_000,
    });
    expect(tools).toHaveLength(2);

    await expect(
      fetchMcpToolsListStdio('node -e "process.exit(2)"', { timeoutMs: 3_000 }),
    ).rejects.toThrow(/exited with code 2/);

    await expect(
      fetchMcpToolsListStdio(
        `node -e ${JSON.stringify("process.stdout.write('Content-Length: abc\\r\\n\\r\\n{}');")}`,
        { timeoutMs: 3_000 },
      ),
    ).rejects.toThrow(/Content-Length/);

    await expect(
      fetchMcpToolsListStdio(
        `node -e ${JSON.stringify(
          "process.stdin.on('data', () => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,error:{message:'bad init'}})+'\\n'));",
        )}`,
        { timeoutMs: 3_000 },
      ),
    ).rejects.toThrow(/bad init/);
  });

  it("handles YAML block scalars, sequences, empty/error inputs, Swagger 2.0, allOf, and derived route names", () => {
    expect(() => parseJsonOrYaml("   ")).toThrow(/empty/);
    expect(parseJsonOrYaml("# only comments\n")).toEqual({});
    expect(() => parseJsonOrYaml("a: 1\n  b: 2")).toThrow(/indentation/);

    const yamlExtras = parseJsonOrYaml(`
summary: |
  line one
  line two
folded: >
  alpha
  beta
items:
- first
-
  nested: true
nullable:
`) as Record<string, unknown>;
    expect(yamlExtras["summary"]).toBe("line one\nline two");
    expect(yamlExtras["folded"]).toBe("alpha beta");
    expect(yamlExtras["items"]).toEqual(["first", { nested: true }]);
    expect(yamlExtras["nullable"]).toBeNull();

    const parsedYaml = parseJsonOrYaml(`
# Comment line
swagger: "2.0"
info: { title: "Shop API", version: "1.0" }
paths:
  /orders/{orderId}:
    parameters:
      - name: orderId
        in: path
        type: string
    get:
      summary: "Get #1 order"
      responses:
        "200":
          schema:
            allOf:
              - type: object
                required: [id]
                properties:
                  id: { type: string }
              - type: object
                properties:
                  paid: { type: boolean }
                  count: { type: integer }
                  notes: { type: string }
    patch:
      responses:
        "200":
          description: ok
  /orders:
    get:
      responses:
        "200":
          description: ok
tags: [v1, true, false, null, 42]
`);
    const tools = convertOpenApiToMcpTools(parsedYaml);
    expect(tools.map((t) => t.name)).toEqual([
      "get_orders_by_order_id",
      "update_orders_by_order_id",
      "list_orders",
    ]);
    expect(tools[0]?.annotations?.readOnlyHint).toBe(true);
    expect(() => convertOpenApiToMcpTools({ notOpenApi: true })).toThrow();
  });
});
