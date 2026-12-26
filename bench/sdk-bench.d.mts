export interface LatencyStats {
  readonly count: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
}

export interface SdkBenchmarkReport {
  readonly generatedAt: string;
  readonly gatewayUrl: string;
  readonly gatewayOk: boolean;
  readonly iterations: number;
  readonly retentionMode: string;
  readonly verifiedZdrReceipts: number;
  readonly timings: {
    readonly createBranch: LatencyStats;
    readonly shadowWrite: LatencyStats;
    readonly ryowRead: LatencyStats;
    readonly diffAndSeal: LatencyStats;
    readonly approveAndCommit: LatencyStats;
  };
}

export function computeLatencyStats(samplesMs: readonly number[]): LatencyStats;

export function runSdkBenchmark(options?: {
  readonly baseUrl?: string;
  readonly iterations?: number;
  readonly retentionMode?: "standard" | "ephemeral";
  readonly env?: Record<string, string | undefined>;
}): Promise<SdkBenchmarkReport>;
