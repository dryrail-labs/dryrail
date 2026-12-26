import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILTIN_MANIFEST_PRESETS,
  getManifestPreset,
  listManifestPresets,
  ManifestRegistry,
  runManifestCli,
  validateManifestDocument,
} from "../src/index.js";

const EXPECTED_PRESET_IDS = [
  "stripe-v1",
  "hubspot-v1",
  "shopify-v1",
  "zendesk-v1",
  "slack-v1",
  "resend-v1",
  "notion-v1",
  "google-calendar-v1",
  "github-v1",
  "linear-v1",
  "jira-v1",
  "postgres-v1",
  "neon-v1",
] as const;

interface FrozenSnapshotFile {
  readonly presetId: string;
  readonly source: string;
  readonly tools: readonly Record<string, unknown>[];
}

function loadSnapshot(presetId: string): FrozenSnapshotFile {
  const filePath = join(import.meta.dirname, "fixtures/mcp-snapshots", `${presetId}.tools.json`);
  return JSON.parse(readFileSync(filePath, "utf8")) as FrozenSnapshotFile;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Curated built-in x-branchwire presets cross-contract", () => {
  it("exposes all 13 curated presets with unique IDs and valid summaries", () => {
    expect(BUILTIN_MANIFEST_PRESETS).toHaveLength(13);
    const ids = BUILTIN_MANIFEST_PRESETS.map((p) => p.id);
    expect(new Set(ids).size).toBe(13);
    for (const expectedId of EXPECTED_PRESET_IDS) {
      expect(getManifestPreset(expectedId)).toBeDefined();
    }

    const summaries = listManifestPresets();
    expect(summaries).toHaveLength(13);
    for (const summary of summaries) {
      const total =
        summary.effectCounts.read +
        summary.effectCounts.write_compensatable +
        summary.effectCounts.write_irreversible +
        summary.effectCounts.branch_native;
      expect(total).toBe(summary.toolCount);
      expect(summary.toolCount).toBeGreaterThan(0);
    }
  });

  it.each(EXPECTED_PRESET_IDS)(
    "validates preset %s against its frozen real MCP tools/list snapshot under ManifestRegistry and --strict",
    async (presetId) => {
      const preset = getManifestPreset(presetId);
      expect(preset).toBeDefined();
      if (preset === undefined) return;

      const snapshot = loadSnapshot(presetId);
      expect(snapshot.presetId).toBe(presetId);
      expect(snapshot.tools.length).toBeGreaterThan(0);

      // 1. Validate standalone preset tool map with strict mode
      const mapReport = validateManifestDocument(preset.tools, {
        strict: true,
        serverId: presetId,
      });
      expect(mapReport.ok).toBe(true);
      expect(mapReport.issues).toEqual([]);

      // 2. Overlay preset over the real frozen tools/list snapshot via ManifestRegistry
      const registry = new ManifestRegistry({
        version: "v1",
        servers: {
          [presetId]: {
            tools: preset.tools,
          },
        },
      });
      const classified = registry.overlayServerTools(presetId, snapshot.tools);
      expect(classified).toHaveLength(snapshot.tools.length);
      for (const entry of classified) {
        expect(entry.blockedInShadow).toBe(false);
        expect(entry.source).toBe("explicit_config");
      }

      // 3. Validate overlaid tools/list via validateManifestDocument --strict
      const overlaidTools = registry.toMcpToolsList(presetId);
      const strictReport = validateManifestDocument(
        { tools: overlaidTools },
        { strict: true, serverId: presetId },
      );
      expect(strictReport.ok).toBe(true);
      expect(strictReport.blockedInShadowCount).toBe(0);
      expect(strictReport.issues).toEqual([]);

      // 4. Verify CLI validate --strict accepts the overlaid preset catalog
      const dir = mkdtempSync(join(tmpdir(), "bw-preset-cli-"));
      tempDirs.push(dir);
      const overlaidCatalogPath = join(dir, `${presetId}.overlaid.json`);
      writeFileSync(overlaidCatalogPath, JSON.stringify({ tools: overlaidTools }, null, 2), "utf8");

      const valStdout: string[] = [];
      const valStderr: string[] = [];
      const validateCode = await runManifestCli(["validate", overlaidCatalogPath, "--strict"], {
        stdout: (l) => valStdout.push(l),
        stderr: (l) => valStderr.push(l),
      });
      expect(validateCode).toBe(0);
      expect(valStderr).toEqual([]);
      expect(valStdout.join("\n")).toContain("PASS");

      // 5. Verify CLI infer works cleanly on the frozen snapshot too
      const stdout: string[] = [];
      const stderr: string[] = [];
      const snapshotPath = join(
        import.meta.dirname,
        "fixtures/mcp-snapshots",
        `${presetId}.tools.json`,
      );
      const inferCode = await runManifestCli(
        ["infer", "--from-file", snapshotPath, "--server", presetId],
        {
          stdout: (l) => stdout.push(l),
          stderr: (l) => stderr.push(l),
        },
      );
      expect(inferCode).toBe(0);
      expect(stderr).toEqual([]);
    },
  );

  it("keeps irreversible operations strictly write_irreversible across high-risk vendors", () => {
    expect(getManifestPreset("stripe-v1")?.tools["create_refund"]?.effect).toBe(
      "write_irreversible",
    );
    expect(getManifestPreset("stripe-v1")?.tools["cancel_subscription"]?.effect).toBe(
      "write_irreversible",
    );
    expect(getManifestPreset("resend-v1")?.tools["send-email"]?.effect).toBe("write_irreversible");
    expect(getManifestPreset("slack-v1")?.tools["slack_post_message"]?.effect).toBe(
      "write_irreversible",
    );
    expect(getManifestPreset("github-v1")?.tools["merge_pull_request"]?.effect).toBe(
      "write_irreversible",
    );
    expect(getManifestPreset("postgres-v1")?.tools["execute_sql"]?.effect).toBe(
      "write_irreversible",
    );
    expect(getManifestPreset("postgres-v1")?.tools["explain_query"]?.effect).toBe(
      "write_irreversible",
    );
  });
});
