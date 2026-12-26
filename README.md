# DryRail

Apache-2.0 open-core CLI and SDK for AI agents mutating real systems: wire-speed MCP redaction, deterministic Trace-to-CI replay gates, `x-dryrail` tool manifests, and offline `Ed25519` ZDR receipt verification.

## Install CLI

```bash
brew install dryrail-labs/tap/dryrail
# or
curl -fsSL https://dryrail.com/install.sh | sh
```

## Packages & Crates

- `crates/dryrail-cli` & `crates/dryrail-core`: Single ~9 MB Rust binary (`dryrail wrap`, `dryrail init`, `dryrail replay`, `dryrail trace`, `dryrail verify-zdr`, `dryrail inspect`).
- `packages/manifest` (`@dryrail/manifest`): `x-dryrail` v1 schema, 13 curated presets, `dryrail-manifest infer`, and fail-closed conformance CLI.
- `packages/sdk` (`@dryrail/sdk`): TypeScript client SDK, branch-scoped MCP URL helpers, and offline `Ed25519` ZDR receipt verification (`verifyZdrReceipt`).
- `fixtures/mcp-servers/*`: Reference Stateless Streamable HTTP MCP servers (`payments`, `inventory`, `crm`, and `shared`).
- `bench/sdk-bench.mjs`: Reproducible SDK latency and ZDR verification benchmark.

## Verify Locally

```bash
pnpm install
pnpm build
pnpm test
cargo test --workspace
npx @dryrail/manifest schema
```

## Documentation

- [x-dryrail Manifest v1 Specification](./docs/spec/manifest-v1.md)
- [Writing x-dryrail Manifests](./docs/guides/writing-manifests.md)
- [Guarantees and Limits](./docs/guarantees.md)
- [Security Model](./docs/security.md)
- [Error Code Catalog](./docs/errors.md)
- [OpenAPI 3.1 Specification](./docs/api/openapi.json)
