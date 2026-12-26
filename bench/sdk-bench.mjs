import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

async function loadSdk() {
  try {
    return await import("@dryrail/sdk");
  } catch {
    return await import("../packages/sdk/dist/index.mjs");
  }
}

const { BranchWireClient, verifyZdrReceipt } = await loadSdk();

export function computeLatencyStats(samplesMs) {
  if (samplesMs.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const at = (pct) => {
    const idx = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
    );
    return Math.round((sorted[idx] ?? 0) * 1000) / 1000;
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    minMs: Math.round((sorted[0] ?? 0) * 1000) / 1000,
    p50Ms: at(50),
    p95Ms: at(95),
    p99Ms: at(99),
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 1000) / 1000,
    meanMs: Math.round((sum / sorted.length) * 1000) / 1000,
  };
}

async function resolveCredentials(baseUrl, env) {
  let agentKey =
    env["DRYRAIL_AGENT_KEY"] ??
    env["DRYRAIL_API_KEY"] ??
    env["BRANCHWIRE_AGENT_KEY"] ??
    env["BRANCHWIRE_API_KEY"];
  let operatorKey = env["DRYRAIL_OPERATOR_KEY"] ?? env["BRANCHWIRE_OPERATOR_KEY"];

  if (!agentKey && (env["DRYRAIL_AUTO_SIGNUP"] ?? env["BRANCHWIRE_AUTO_SIGNUP"]) === "1") {
    const anon = new BranchWireClient({ baseUrl });
    const signup = await anon.signup({
      name: `sdk-bench-${Date.now()}`,
    });
    agentKey = signup.agentKey.key;
    operatorKey = operatorKey ?? signup.operatorKey.key;
  }

  if (!agentKey) {
    throw new Error(
      "Missing DRYRAIL_API_KEY / DRYRAIL_AGENT_KEY (or set DRYRAIL_AUTO_SIGNUP=1 against a sandbox gateway).",
    );
  }

  return { agentKey, operatorKey };
}

export async function runSdkBenchmark(options = {}) {
  const env = options.env ?? process.env;
  const baseUrl = (
    options.baseUrl ??
    env["BRANCHWIRE_GATEWAY_URL"] ??
    "http://127.0.0.1:8787"
  ).replace(/\/+$/, "");
  const iterations = Number(options.iterations ?? env["BRANCHWIRE_BENCH_ITERS"] ?? 25);
  const retentionMode = options.retentionMode ?? env["BRANCHWIRE_RETENTION_MODE"] ?? "ephemeral";
  const writeTool = env["BRANCHWIRE_BENCH_WRITE_TOOL"] ?? "crm__create_contact";
  const readTool = env["BRANCHWIRE_BENCH_READ_TOOL"] ?? "crm__list_contacts";

  const { agentKey, operatorKey } = await resolveCredentials(baseUrl, env);
  const agentClient = new BranchWireClient({ baseUrl, apiKey: agentKey });
  const operatorClient = operatorKey
    ? new BranchWireClient({ baseUrl, apiKey: operatorKey })
    : undefined;

  const health = await agentClient.healthz();
  const zdrKeys = retentionMode === "ephemeral" ? await agentClient.getZdrPublicKeys() : undefined;

  const createTimings = [];
  const mcpWriteTimings = [];
  const mcpReadTimings = [];
  const sealTimings = [];
  const commitTimings = [];
  let verifiedZdrReceipts = 0;

  for (let i = 0; i < iterations; i++) {
    const tCreate = performance.now();
    const branch = await agentClient.createBranch({
      retentionMode: retentionMode === "ephemeral" ? "ephemeral" : "standard",
      metadata: { benchmark: "sdk-bench", iteration: i },
    });
    createTimings.push(performance.now() - tCreate);

    const tWrite = performance.now();
    await agentClient.callMcp(
      "tools/call",
      {
        name: writeTool,
        arguments: {
          email: `bench-${i}@example.test`,
          name: `Bench Contact ${i}`,
        },
      },
      { branchId: branch.id, mode: "shadow" },
    );
    mcpWriteTimings.push(performance.now() - tWrite);

    const tRead = performance.now();
    await agentClient.callMcp(
      "tools/call",
      {
        name: readTool,
        arguments: { email: `bench-${i}@example.test` },
      },
      { branchId: branch.id, mode: "shadow" },
    );
    mcpReadTimings.push(performance.now() - tRead);

    const tSeal = performance.now();
    const diff = await agentClient.getBranchDiff(branch.id);
    const sealed = await agentClient.sealBranch(branch.id);
    sealTimings.push(performance.now() - tSeal);

    if (diff.hash !== sealed.hash) {
      throw new Error(`Plan hash mismatch on branch ${branch.id}.`);
    }

    if (operatorClient !== undefined) {
      const tCommit = performance.now();
      let approvalToken;
      if (env["BRANCHWIRE_BENCH_EVALUATE"] === "1") {
        const evaluated = await operatorClient.evaluatePlan(sealed.planId);
        approvalToken = evaluated.approvalToken;
      }
      if (!approvalToken) {
        const approved = await operatorClient.approvePlan(sealed.planId, {
          expectedPlanHash: sealed.hash,
          reason: "sdk-bench verification",
        });
        approvalToken = approved.approvalToken;
      }
      const committed = await operatorClient.commitBranch(branch.id, { approvalToken });
      commitTimings.push(performance.now() - tCommit);

      if (committed.status !== "committed") {
        throw new Error(
          `Expected committed status on ${branch.id}, got ${String(committed.status)}.`,
        );
      }

      if (retentionMode === "ephemeral" && zdrKeys !== undefined) {
        const receipt = committed.zdrReceipt ?? (await operatorClient.getZdrReceipt(branch.id));
        if (!verifyZdrReceipt(receipt, zdrKeys)) {
          throw new Error(`Ed25519 ZDR receipt verification failed for branch ${branch.id}.`);
        }
        verifiedZdrReceipts++;
      }
    } else {
      await agentClient.discardBranch(branch.id);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    gatewayUrl: baseUrl,
    gatewayOk: health.ok,
    iterations,
    retentionMode,
    verifiedZdrReceipts,
    timings: {
      createBranch: computeLatencyStats(createTimings),
      shadowWrite: computeLatencyStats(mcpWriteTimings),
      ryowRead: computeLatencyStats(mcpReadTimings),
      diffAndSeal: computeLatencyStats(sealTimings),
      approveAndCommit: computeLatencyStats(commitTimings),
    },
  };
}

function renderSummary(report) {
  const rows = [
    ["createBranch", report.timings.createBranch],
    ["shadowWrite", report.timings.shadowWrite],
    ["ryowRead", report.timings.ryowRead],
    ["diffAndSeal", report.timings.diffAndSeal],
    ["approveAndCommit", report.timings.approveAndCommit],
  ];
  const lines = [
    `# BranchWire SDK Benchmark`,
    `- Gateway: ${report.gatewayUrl} (ok=${String(report.gatewayOk)})`,
    `- Iterations: ${String(report.iterations)}, Retention: ${report.retentionMode}, Verified ZDR receipts: ${String(report.verifiedZdrReceipts)}`,
    "",
    "| Stage | Count | p50 (ms) | p95 (ms) | p99 (ms) | Mean (ms) |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const [label, stats] of rows) {
    lines.push(
      `| ${label} | ${stats.count} | ${stats.p50Ms} | ${stats.p95Ms} | ${stats.p99Ms} | ${stats.meanMs} |`,
    );
  }
  return lines.join("\n");
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href;

if (isEntrypoint) {
  runSdkBenchmark()
    .then((report) => {
      const outPath = process.env["BRANCHWIRE_BENCH_OUT"];
      if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
      }
      console.log(renderSummary(report));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
