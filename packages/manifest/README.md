# @dryrail/manifest

Apache-2.0 schema, template evaluator, fail-closed registry, and conformance CLI for the `x-dryrail` v1 MCP tool contract.

## Installation

```bash
pnpm add @dryrail/manifest
```

## Conformance CLI

Validate a local `x-dryrail` manifest, `dryrail.config` JSON, or a live Stateless Streamable HTTP MCP endpoint (`tools/list`):

```bash
npx @dryrail/manifest validate ./tools-list.json
npx @dryrail/manifest validate http://127.0.0.1:4001/mcp --strict --json
```

Print the canonical Draft 2020-12 JSON Schema for IDE autocompletion:

```bash
npx @dryrail/manifest schema > manifest-v1.schema.json
```

## Programmatic API

- `parseManifest(input)` - validates a single `x-dryrail` v1 manifest (or `x-branchwire` alias).
- `ManifestRegistry` - overlays `x-dryrail` configs onto MCP `tools/list` catalogs, enforces fail-closed shadow classification, and validates cross-tool references.
- `validateManifestDocument(input)` / `validateManifestTarget(pathOrUrl)` - runs conformance checks including `idPointer` validation and `compensateWith` cycle detection.
- `exportManifestJsonSchema()` - generates the Draft 2020-12 JSON Schema (`@dryrail/manifest/schemas/x-dryrail.v1.json`).
