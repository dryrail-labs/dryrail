import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fetchMcpToolsList,
  formatConformanceReport,
  MANIFEST_JSON_SCHEMA_ID,
  runManifestCli,
  validateManifestDocument,
  validateManifestTarget,
} from "../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bw-manifest-cli-"));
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

const VALID_TOOLS_CATALOG = {
  tools: [
    {
      name: "get_order",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: true },
      "x-branchwire": {
        version: "v1",
        effect: "read",
        readSemantics: { entityType: "order", targetArgPointer: "/id" },
      },
    },
    {
      name: "create_refund",
      inputSchema: {
        type: "object",
        properties: { order_id: { type: "string" }, amount: { type: "number" } },
        required: ["order_id", "amount"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        additionalProperties: false,
      },
      "x-branchwire": {
        version: "v1",
        effect: "write_compensatable",
        operation: "insert",
        entityType: "refund",
        idPointer: "/id",
        preFlightRead: {
          tool: "get_order",
          args: { id: "{{ args.order_id }}" },
          assert: [{ pointer: "/refundable", equals: true }],
        },
        compensateWith: {
          tool: "cancel_refund",
          args: { id: "{{ result.id }}" },
        },
        idempotency: { strategy: "header", name: "Idempotency-Key" },
      },
    },
    {
      name: "cancel_refund",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
      "x-branchwire": {
        version: "v1",
        effect: "write_irreversible",
        operation: "delete",
        entityType: "refund",
        targetArgPointer: "/id",
      },
    },
  ],
};

describe("@branchwire/manifest conformance kit & CLI", () => {
  it("validates valid MCP tools/list catalogs, BranchWireConfig, and single manifests", () => {
    const listReport = validateManifestDocument(VALID_TOOLS_CATALOG, {
      strict: true,
      serverId: "payments",
    });
    expect(listReport.ok).toBe(true);
    expect(listReport.targetType).toBe("mcp_tools_list");
    expect(listReport.toolCount).toBe(3);
    expect(listReport.explicitCount).toBe(3);
    expect(listReport.blockedInShadowCount).toBe(0);
    expect(listReport.issues).toEqual([]);

    const configReport = validateManifestDocument({
      version: "v1",
      servers: {
        payments: {
          tools: {
            get_order: VALID_TOOLS_CATALOG.tools[0]?.["x-branchwire"],
          },
        },
      },
    });
    expect(configReport.ok).toBe(true);
    expect(configReport.targetType).toBe("branchwire_config");
    expect(configReport.toolCount).toBe(1);

    const singleReport = validateManifestDocument(VALID_TOOLS_CATALOG.tools[0]?.["x-branchwire"]);
    expect(singleReport.ok).toBe(true);
    expect(singleReport.targetType).toBe("single_manifest");
  });

  it("detects idPointer errors (missing on insert, invalid RFC 6901, root pointer, and closed outputSchema mismatch)", () => {
    const missingIdPointer = validateManifestDocument({
      version: "v1",
      effect: "write_irreversible",
      operation: "insert",
      entityType: "order",
    });
    expect(missingIdPointer.ok).toBe(false);
    expect(missingIdPointer.issues.some((i) => i.path === "/idPointer")).toBe(true);

    const badSyntaxIdPointer = validateManifestDocument({
      version: "v1",
      effect: "write_irreversible",
      operation: "insert",
      entityType: "order",
      idPointer: "id_without_slash",
    });
    expect(badSyntaxIdPointer.ok).toBe(false);
    expect(badSyntaxIdPointer.issues.some((i) => i.path === "/idPointer")).toBe(true);

    const rootIdPointer = validateManifestDocument([
      {
        name: "create_item",
        inputSchema: { type: "object", properties: {} },
        "x-branchwire": {
          version: "v1",
          effect: "write_irreversible",
          operation: "insert",
          entityType: "item",
          idPointer: "",
        },
      },
    ]);
    expect(rootIdPointer.ok).toBe(false);
    expect(rootIdPointer.issues[0]?.message).toContain("non-root idPointer");

    const mismatchedOutputSchema = validateManifestDocument([
      {
        name: "create_item",
        inputSchema: { type: "object", properties: {} },
        outputSchema: {
          type: "object",
          properties: { item_uuid: { type: "string" } },
          additionalProperties: false,
        },
        "x-branchwire": {
          version: "v1",
          effect: "write_irreversible",
          operation: "insert",
          entityType: "item",
          idPointer: "/id",
        },
      },
    ]);
    expect(mismatchedOutputSchema.ok).toBe(false);
    expect(mismatchedOutputSchema.issues[0]?.message).toContain("outputSchema.properties");
  });

  it("detects direct and multi-hop cycles in compensateWith across MCP catalogs and manifest maps", () => {
    const twoHopCycle = validateManifestDocument({
      tools: [
        {
          name: "step_a",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
          "x-branchwire": {
            version: "v1",
            effect: "write_compensatable",
            compensateWith: { tool: "step_b", args: { id: "{{ result.id }}" } },
          },
        },
        {
          name: "step_b",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
          "x-branchwire": {
            version: "v1",
            effect: "write_compensatable",
            compensateWith: { tool: "step_a", args: { id: "{{ result.id }}" } },
          },
        },
      ],
    });
    expect(twoHopCycle.ok).toBe(false);
    expect(twoHopCycle.issues.some((i) => i.message.includes("Compensation cycle detected"))).toBe(
      true,
    );

    const threeHopMapCycle = validateManifestDocument({
      a: {
        version: "v1",
        effect: "write_compensatable",
        compensateWith: { tool: "b", args: { id: "1" } },
      },
      b: {
        version: "v1",
        effect: "write_compensatable",
        compensateWith: { tool: "c", args: { id: "1" } },
      },
      c: {
        version: "v1",
        effect: "write_compensatable",
        compensateWith: { tool: "a", args: { id: "1" } },
      },
    });
    expect(threeHopMapCycle.ok).toBe(false);
    expect(
      threeHopMapCycle.issues.some((i) => i.message.includes("Compensation cycle detected")),
    ).toBe(true);
  });

  it("enforces strict mode for unannotated non-readonly tools", () => {
    const doc = {
      tools: [
        {
          name: "mystery_tool",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
    const warnOnly = validateManifestDocument(doc, { strict: false });
    expect(warnOnly.ok).toBe(true);
    expect(warnOnly.blockedInShadowCount).toBe(1);
    expect(warnOnly.warnings).toHaveLength(1);

    const strictFail = validateManifestDocument(doc, { strict: true });
    expect(strictFail.ok).toBe(false);
    expect(strictFail.issues).toHaveLength(1);
  });

  it("validates live MCP HTTP endpoints (JSON and SSE text/event-stream) via validateManifestTarget & CLI", async () => {
    let responseMode: "json" | "sse" = "json";
    let capturedAuth = "";

    const server = createServer((req, res) => {
      capturedAuth = req.headers.authorization ?? "";
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: VALID_TOOLS_CATALOG,
      });
      if (responseMode === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${String(addr.port)}/mcp`;

    try {
      const jsonReport = await validateManifestTarget(url, {
        strict: true,
        headers: { Authorization: "Bearer test-token" },
      });
      expect(jsonReport.ok).toBe(true);
      expect(jsonReport.toolCount).toBe(3);
      expect(capturedAuth).toBe("Bearer test-token");

      responseMode = "sse";
      const outLines: string[] = [];
      const errLines: string[] = [];
      const code = await runManifestCli(["validate", url, "--strict", "--json"], {
        stdout: (line) => outLines.push(line),
        stderr: (line) => errLines.push(line),
      });
      expect(code).toBe(0);
      expect(errLines).toEqual([]);
      const parsedOut = JSON.parse(outLines.join("\n")) as { ok: boolean; toolCount: number };
      expect(parsedOut.ok).toBe(true);
      expect(parsedOut.toolCount).toBe(3);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("runs CLI commands schema, validate <file>, and invalid inputs with deterministic exit codes", async () => {
    const dir = makeTempDir();
    const validPath = join(dir, "valid.json");
    const invalidPath = join(dir, "invalid.json");
    writeFileSync(validPath, JSON.stringify(VALID_TOOLS_CATALOG), "utf8");
    writeFileSync(
      invalidPath,
      JSON.stringify({
        a: {
          version: "v1",
          effect: "write_compensatable",
          compensateWith: { tool: "b", args: {} },
        },
        b: {
          version: "v1",
          effect: "write_compensatable",
          compensateWith: { tool: "a", args: {} },
        },
      }),
      "utf8",
    );

    const schemaOut: string[] = [];
    const schemaCode = await runManifestCli(["schema"], {
      stdout: (l) => schemaOut.push(l),
      stderr: () => {},
    });
    expect(schemaCode).toBe(0);
    const schemaJson = JSON.parse(schemaOut.join("\n")) as { $schema: string; $id: string };
    expect(schemaJson.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schemaJson.$id).toBe(MANIFEST_JSON_SCHEMA_ID);

    const passOut: string[] = [];
    const passCode = await runManifestCli(["validate", validPath, "--strict"], {
      stdout: (l) => passOut.push(l),
      stderr: () => {},
    });
    expect(passCode).toBe(0);
    expect(passOut.join("\n")).toContain("PASS");

    const failOut: string[] = [];
    const failCode = await runManifestCli(["validate", invalidPath], {
      stdout: (l) => failOut.push(l),
      stderr: () => {},
    });
    expect(failCode).toBe(1);
    expect(failOut.join("\n")).toContain("Compensation cycle detected");

    const badCmdCode = await runManifestCli(["unknown"], {
      stdout: () => {},
      stderr: () => {},
    });
    expect(badCmdCode).toBe(2);

    const formatted = formatConformanceReport(validateManifestDocument(VALID_TOOLS_CATALOG), false);
    expect(formatted).not.toContain("\u2014");
    expect(formatted).not.toContain("\u2013");
  });

  it("handles edge cases in document formats, MCP HTTP error handling, and CLI flags", async () => {
    // Non-object / invalid config / single McpToolDefinition / empty strict map / invalid single manifest
    expect(validateManifestDocument("not-an-object").ok).toBe(false);
    expect(validateManifestDocument({ servers: "bad" }).ok).toBe(false);
    expect(validateManifestDocument({ effect: "invalid_effect" }).ok).toBe(false);
    expect(validateManifestDocument({}, { strict: true }).ok).toBe(false);
    expect(
      validateManifestDocument({
        name: "ping",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      }).inferredReadonlyCount,
    ).toBe(1);
    expect(
      validateManifestDocument([
        {
          name: 123,
          inputSchema: {},
        },
      ]).ok,
    ).toBe(false);
    expect(
      validateManifestDocument({
        bad_tool: { effect: "write_compensatable" },
      }).ok,
    ).toBe(false);
    expect(
      validateManifestDocument({
        a: {
          version: "v1",
          effect: "write_compensatable",
          compensateWith: { tool: "missing", args: {} },
        },
      }).ok,
    ).toBe(false);

    // Formatting with warnings + errors and JSON
    const warnReport = validateManifestDocument([{ name: "unannotated", inputSchema: {} }]);
    const warnText = formatConformanceReport(warnReport, false);
    expect(warnText).toContain("Warnings:");
    const jsonText = formatConformanceReport(warnReport, true);
    expect(JSON.parse(jsonText)).toMatchObject({ ok: true, blockedInShadowCount: 1 });

    // fetchMcpToolsList error cases
    await expect(fetchMcpToolsList("not a url")).rejects.toThrow(/Invalid MCP server URL/);
    await expect(fetchMcpToolsList("ftp://example.com/mcp")).rejects.toThrow(
      /Unsupported MCP URL protocol/,
    );

    let mode: "http500" | "rpcError" | "badShape" | "badSse" = "http500";
    const srv = createServer((_req, res) => {
      if (mode === "http500") {
        res.writeHead(500);
        res.end("err");
        return;
      }
      if (mode === "rpcError") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "bad rpc" } }));
        return;
      }
      if (mode === "badShape") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: ping\ndata: not-json\n\n");
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as AddressInfo;
    const url = `http://127.0.0.1:${String(addr.port)}/mcp`;
    try {
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/HTTP 500/);
      mode = "rpcError";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/bad rpc/);
      mode = "badShape";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/missing result\.tools/);
      mode = "badSse";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/Unable to extract/);
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
    }

    // CLI flags and error exit codes
    const helpOut: string[] = [];
    expect(
      await runManifestCli(["--help"], { stdout: (l) => helpOut.push(l), stderr: () => {} }),
    ).toBe(0);
    expect(helpOut.join("\n")).toContain("Usage:");

    expect(await runManifestCli([], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(await runManifestCli(["--bad-flag"], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(await runManifestCli(["validate"], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(
      await runManifestCli(["validate", "x.json", "--header", "NoColon"], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(2);
    expect(
      await runManifestCli(["validate", "x.json", "--timeout-ms", "0"], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(2);
    expect(
      await runManifestCli(
        ["validate", "/nonexistent/file.json", "--timeout-ms", "500", "--header", "X-Test: 1"],
        {
          stdout: () => {},
          stderr: () => {},
        },
      ),
    ).toBe(2);
  });

  it("handles edge cases in document formats, MCP HTTP error handling, and CLI flags", async () => {
    // Non-object / invalid config / single McpToolDefinition / empty strict map / invalid single manifest
    expect(validateManifestDocument("not-an-object").ok).toBe(false);
    expect(validateManifestDocument({ servers: "bad" }).ok).toBe(false);
    expect(validateManifestDocument({ effect: "invalid_effect" }).ok).toBe(false);
    expect(validateManifestDocument({}, { strict: true }).ok).toBe(false);
    expect(
      validateManifestDocument({
        name: "ping",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      }).inferredReadonlyCount,
    ).toBe(1);
    expect(
      validateManifestDocument([
        {
          name: 123,
          inputSchema: {},
        },
      ]).ok,
    ).toBe(false);
    expect(
      validateManifestDocument({
        bad_tool: { effect: "write_compensatable" },
      }).ok,
    ).toBe(false);
    expect(
      validateManifestDocument({
        a: {
          version: "v1",
          effect: "write_compensatable",
          compensateWith: { tool: "missing", args: {} },
        },
      }).ok,
    ).toBe(false);

    // Formatting with warnings + errors and JSON
    const warnReport = validateManifestDocument([{ name: "unannotated", inputSchema: {} }]);
    const warnText = formatConformanceReport(warnReport, false);
    expect(warnText).toContain("Warnings:");
    const jsonText = formatConformanceReport(warnReport, true);
    expect(JSON.parse(jsonText)).toMatchObject({ ok: true, blockedInShadowCount: 1 });

    // fetchMcpToolsList error cases
    await expect(fetchMcpToolsList("not a url")).rejects.toThrow(/Invalid MCP server URL/);
    await expect(fetchMcpToolsList("ftp://example.com/mcp")).rejects.toThrow(
      /Unsupported MCP URL protocol/,
    );

    let mode: "http500" | "rpcError" | "badShape" | "badSse" = "http500";
    const srv = createServer((_req, res) => {
      if (mode === "http500") {
        res.writeHead(500);
        res.end("err");
        return;
      }
      if (mode === "rpcError") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "bad rpc" } }));
        return;
      }
      if (mode === "badShape") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: ping\ndata: not-json\n\n");
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address() as AddressInfo;
    const url = `http://127.0.0.1:${String(addr.port)}/mcp`;
    try {
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/HTTP 500/);
      mode = "rpcError";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/bad rpc/);
      mode = "badShape";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/missing result\.tools/);
      mode = "badSse";
      await expect(fetchMcpToolsList(url)).rejects.toThrow(/Unable to extract/);
    } finally {
      await new Promise<void>((resolve, reject) => srv.close((e) => (e ? reject(e) : resolve())));
    }

    // CLI flags and error exit codes
    const helpOut: string[] = [];
    expect(
      await runManifestCli(["--help"], { stdout: (l) => helpOut.push(l), stderr: () => {} }),
    ).toBe(0);
    expect(helpOut.join("\n")).toContain("Usage:");

    expect(await runManifestCli([], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(await runManifestCli(["--bad-flag"], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(await runManifestCli(["validate"], { stdout: () => {}, stderr: () => {} })).toBe(2);
    expect(
      await runManifestCli(["validate", "x.json", "--header", "NoColon"], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(2);
    expect(
      await runManifestCli(["validate", "x.json", "--timeout-ms", "0"], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(2);
    expect(
      await runManifestCli(
        ["validate", "/nonexistent/file.json", "--timeout-ms", "500", "--header", "X-Test: 1"],
        {
          stdout: () => {},
          stderr: () => {},
        },
      ),
    ).toBe(2);
  });
});
