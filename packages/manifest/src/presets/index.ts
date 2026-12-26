import { ENGINEERING_PRESETS } from "./engineering.js";
import { OPERATIONS_PRESETS } from "./operations.js";
import { REVENUE_PRESETS } from "./revenue.js";
import type { ManifestPreset, ManifestPresetSummary } from "./types.js";

export type {
  ManifestPreset,
  ManifestPresetCategory,
  ManifestPresetSnapshotContract,
  ManifestPresetSummary,
} from "./types.js";

export const BUILTIN_MANIFEST_PRESETS: readonly ManifestPreset[] = [
  ...REVENUE_PRESETS,
  ...OPERATIONS_PRESETS,
  ...ENGINEERING_PRESETS,
];

const PRESET_MAP = new Map<string, ManifestPreset>(
  BUILTIN_MANIFEST_PRESETS.map((preset) => [preset.id, preset]),
);

/**
 * Returns a single built-in manifest preset by ID (e.g. `"stripe-v1"`), or `undefined` if unknown.
 */
export function getManifestPreset(presetId: string): ManifestPreset | undefined {
  return PRESET_MAP.get(presetId);
}

/**
 * Lists concise summaries of all built-in verified manifest presets.
 */
export function listManifestPresets(): readonly ManifestPresetSummary[] {
  return BUILTIN_MANIFEST_PRESETS.map((preset) => {
    const counts = {
      read: 0,
      write_compensatable: 0,
      write_irreversible: 0,
      branch_native: 0,
    };
    const toolNames = Object.keys(preset.tools);
    for (const toolName of toolNames) {
      const manifest = preset.tools[toolName];
      if (manifest !== undefined) {
        counts[manifest.effect]++;
      }
    }
    return {
      id: preset.id,
      vendor: preset.vendor,
      version: preset.version,
      category: preset.category,
      displayName: preset.displayName,
      officialPackageOrUrl: preset.officialPackageOrUrl,
      description: preset.description,
      toolCount: toolNames.length,
      effectCounts: counts,
      toolNames,
    };
  });
}
