import type { BranchWireManifestV1, McpToolDefinition } from "../schema.js";

export type ManifestPresetCategory = "revenue" | "operations" | "engineering";

export interface ManifestPreset {
  readonly id: string;
  readonly vendor: string;
  readonly version: string;
  readonly category: ManifestPresetCategory;
  readonly displayName: string;
  readonly officialPackageOrUrl: string;
  readonly description: string;
  readonly tools: Readonly<Record<string, BranchWireManifestV1>>;
  readonly notes?: readonly string[];
}

export interface ManifestPresetSummary {
  readonly id: string;
  readonly vendor: string;
  readonly version: string;
  readonly category: ManifestPresetCategory;
  readonly displayName: string;
  readonly officialPackageOrUrl: string;
  readonly description: string;
  readonly toolCount: number;
  readonly effectCounts: {
    readonly read: number;
    readonly write_compensatable: number;
    readonly write_irreversible: number;
    readonly branch_native: number;
  };
  readonly toolNames: readonly string[];
}

export interface ManifestPresetSnapshotContract {
  readonly presetId: string;
  readonly tools: readonly McpToolDefinition[];
}
