//! Clap CLI definitions for the unified `dryrail` binary.

use clap::{Args, Parser, Subcommand, ValueEnum};
use std::path::PathBuf;

/// `DryRail` CLI: transactional security, PII/secret redaction, and observability
/// sidecar for MCP agents and local tools.
#[derive(Debug, Parser)]
#[command(name = "dryrail", version, about, long_about = None)]
pub struct Cli {
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Wrap a local stdio MCP server or upstream HTTP MCP endpoint with policy,
    /// wire-speed PII/secret redaction, Gateway dry-run bridging, and async telemetry.
    Wrap(Box<WrapArgs>),

    /// Verify a `DryRail` Gateway ZDR Ed25519 receipt offline.
    VerifyZdr(VerifyZdrArgs),

    /// Scan and redact a JSON or text payload using `DryRail` wire-speed rules.
    Inspect(InspectArgs),

    /// Export `DryRail` Trace sessions into PII-free `.dryrail-case.json` cassettes.
    Trace(TraceArgs),

    /// Run deterministic Trace-to-CI regression cassettes against Gateway Dry-Run and Plan Diff.
    Replay(ReplayArgs),

    /// Initialize an `x-dryrail` manifest from a built-in preset or live MCP server (`tools/list`).
    Init(InitArgs),
}

#[derive(Debug, Args)]
#[allow(clippy::struct_excessive_bools)]
pub struct WrapArgs {
    /// Optional local HTTP listen address (e.g. 127.0.0.1:8790) to expose POST /mcp.
    /// When omitted, runs as a transparent stdio JSON-RPC proxy.
    #[arg(long, env = "DRYRAIL_LISTEN")]
    pub listen: Option<String>,

    /// Upstream HTTP MCP endpoint URL when wrapping a remote server instead of a child command.
    #[arg(long, env = "DRYRAIL_UPSTREAM_URL")]
    pub upstream_url: Option<String>,

    /// Path to a JSON policy configuration file matching `dryrail_core::policy::PolicyConfig`.
    #[arg(long, env = "DRYRAIL_POLICY")]
    pub policy: Option<PathBuf>,

    /// Path to a `DryRail` `x-dryrail` JSON manifest file to classify tool effects.
    #[arg(long, env = "DRYRAIL_MANIFEST")]
    pub manifest: Option<PathBuf>,

    /// Built-in `DryRail` manifest preset ID (e.g. `stripe-v1`, `github-v1`, `neon-v1`).
    #[arg(long, env = "DRYRAIL_PRESET")]
    pub preset: Option<String>,

    /// Logical server name reported in telemetry and routing metadata.
    #[arg(long, default_value = "local-mcp", env = "DRYRAIL_SERVER_NAME")]
    pub server_name: String,

    /// Block outbound tools/call invocations when secret material is detected.
    #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
    pub block_on_secret: bool,

    /// Redact PII (emails, SSNs, Luhn-valid cards) alongside secrets.
    #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
    pub redact_pii: bool,

    /// Redact secrets and PII in inbound tool responses before reaching the LLM.
    #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
    pub redact_inbound: bool,

    /// Redact secrets and PII in outbound tool arguments before forwarding.
    #[arg(long, default_value_t = false, action = clap::ArgAction::Set)]
    pub redact_outbound: bool,

    /// `DryRail` Gateway base URL for routing mutating calls into shadow branches.
    #[arg(long, env = "DRYRAIL_GATEWAY_URL")]
    pub gateway: Option<String>,

    /// Operator/agent bearer token for `DryRail` Gateway.
    #[arg(long, env = "DRYRAIL_GATEWAY_TOKEN")]
    pub gateway_token: Option<String>,

    /// Explicit Gateway branch ID; when omitted, auto-creates an ephemeral branch on demand.
    #[arg(long, env = "DRYRAIL_GATEWAY_BRANCH")]
    pub gateway_branch: Option<String>,

    /// Route all tools/call invocations (reads and writes) to Gateway when --gateway is set.
    #[arg(long, default_value_t = false)]
    pub gateway_all: bool,

    /// `DryRail` Trace ingest endpoint URL.
    #[arg(long, env = "DRYRAIL_TRACE_ENDPOINT")]
    pub trace_endpoint: Option<String>,

    /// Project ingest key for `DryRail` Trace (`x-dryrail-key`).
    #[arg(long, env = "DRYRAIL_TRACE_KEY")]
    pub trace_key: Option<String>,

    /// OpenTelemetry OTLP/HTTP trace endpoint (e.g. `http://127.0.0.1:4318/v1/traces`).
    #[arg(long, env = "DRYRAIL_OTLP_ENDPOINT")]
    pub otlp_endpoint: Option<String>,

    /// Optional JSONL local audit log path (never receives raw unredacted secrets).
    #[arg(long, env = "DRYRAIL_AUDIT_LOG")]
    pub audit_log: Option<PathBuf>,

    /// Record this MCP session into a PII-free `.dryrail-case.json` cassette for CI replay.
    #[arg(long, env = "DRYRAIL_RECORD")]
    pub record: Option<PathBuf>,

    /// Optional case ID to embed when `--record` is enabled.
    #[arg(long)]
    pub record_case_id: Option<String>,

    /// Optional human-readable title to embed when `--record` is enabled.
    #[arg(long)]
    pub record_title: Option<String>,

    /// Child MCP server command and arguments (after `--`), e.g. `-- python -m my_mcp`.
    #[arg(last = true, required = false)]
    pub command: Vec<String>,
}

#[derive(Debug, Args)]
pub struct VerifyZdrArgs {
    /// Path to JSON file containing a `ZdrReceipt` exported by `DryRail` Gateway.
    #[arg(long)]
    pub receipt: PathBuf,

    /// Path to JSON file from /.well-known/dryrail-zdr-keys.json.
    #[arg(long)]
    pub keys: PathBuf,
}

#[derive(Debug, Args)]
pub struct InspectArgs {
    /// Input file path, or '-' to read from stdin.
    #[arg(long, default_value = "-")]
    pub input: String,

    /// Parse and redact structurally as JSON when possible.
    #[arg(long, default_value_t = true, action = clap::ArgAction::Set)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct TraceArgs {
    #[command(subcommand)]
    pub command: TraceSubcommand,
}

#[derive(Debug, Subcommand)]
pub enum TraceSubcommand {
    /// Export a Trace `sessionId` (including `AGENTIC_LOOP_DETECTED` or `TOOL_SCHEMA_REJECTION`)
    /// into a deterministic, PII-free `.dryrail-case.json` cassette.
    Export(TraceExportArgs),
}

#[derive(Debug, Args)]
pub struct TraceExportArgs {
    /// Trace session ID to export.
    pub session_id: String,

    /// Input Trace RUM file (JSON batch, JSON array, or JSONL), or '-' for stdin.
    #[arg(long, default_value = "-")]
    pub input: String,

    /// Optional remote Trace export/query URL to fetch events from instead of reading --input.
    #[arg(long, env = "DRYRAIL_TRACE_URL")]
    pub trace_url: Option<String>,

    /// Optional Trace API key (`x-dryrail-key`) when fetching from --trace-url.
    #[arg(long, env = "DRYRAIL_TRACE_KEY")]
    pub trace_key: Option<String>,

    /// Optional JSON file containing MCP `tools/list` definitions to embed in the cassette.
    #[arg(long)]
    pub tools: Option<PathBuf>,

    /// Optional JSON file containing frozen `SnapshotReadCache` / `BranchInspectDto` read mocks.
    #[arg(long)]
    pub snapshots: Option<PathBuf>,

    /// Output `.dryrail-case.json` path (prints to stdout when omitted).
    #[arg(long, short = 'o')]
    pub output: Option<PathBuf>,

    /// Logical server name recorded in cassette metadata.
    #[arg(long)]
    pub server_name: Option<String>,

    /// Optional expected Gateway Plan Hash assertion.
    #[arg(long)]
    pub expected_plan_hash: Option<String>,

    /// Disallowed tool name(s) that must never be invoked during CI replay.
    #[arg(long)]
    pub must_not_call: Vec<String>,

    /// Require Saga reverse-compensation verification during CI replay.
    #[arg(long, default_value_t = false)]
    pub saga_compensation_verified: bool,
}

#[derive(Debug, Args)]
pub struct ReplayArgs {
    #[command(subcommand)]
    pub command: ReplaySubcommand,
}

#[derive(Debug, Subcommand)]
pub enum ReplaySubcommand {
    /// Execute `.dryrail-case.json` cassettes deterministically and emit CI reports.
    Run(ReplayRunArgs),

    /// Validate `.dryrail-case.json` schema and verify zero unredacted secrets or PII.
    Validate(ReplayValidateArgs),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ReplayOutputFormat {
    Terminal,
    Json,
    Sarif,
    Markdown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum ReplayEngineMode {
    Auto,
    Ts,
    Rust,
}

#[derive(Debug, Args)]
pub struct ReplayRunArgs {
    /// Cassette file(s) or directories containing `.dryrail-case.json` files.
    #[arg(required = true)]
    pub paths: Vec<PathBuf>,

    /// Primary stdout report format.
    #[arg(long, value_enum, default_value_t = ReplayOutputFormat::Terminal)]
    pub format: ReplayOutputFormat,

    /// Write SARIF v2.1.0 report to file for GitHub Code Scanning / PR gates.
    #[arg(long)]
    pub sarif_out: Option<PathBuf>,

    /// Write Pull Request Markdown summary to file.
    #[arg(long)]
    pub pr_summary: Option<PathBuf>,

    /// Write full JSON report to file.
    #[arg(long)]
    pub json_out: Option<PathBuf>,

    /// Optional live `DryRail` Gateway base URL.
    #[arg(long, env = "DRYRAIL_GATEWAY_URL")]
    pub gateway: Option<String>,

    /// Optional bearer token for live Gateway.
    #[arg(long, env = "DRYRAIL_GATEWAY_TOKEN")]
    pub gateway_token: Option<String>,

    /// Execution engine: auto (uses in-process TS Gateway+Planner if built), ts, or rust.
    #[arg(long, value_enum, default_value_t = ReplayEngineMode::Auto)]
    pub engine: ReplayEngineMode,

    /// Fail when a read tool call misses all frozen `read_mocks` in the cassette.
    #[arg(long, default_value_t = false)]
    pub fail_on_mock_miss: bool,
}

#[derive(Debug, Args)]
pub struct ReplayValidateArgs {
    /// Cassette file(s) or directories to validate.
    #[arg(required = true)]
    pub paths: Vec<PathBuf>,
}

#[derive(Debug, Args)]
pub struct InitArgs {
    /// List all curated built-in presets (`stripe-v1`, `hubspot-v1`, `postgres-v1`, `neon-v1`, `github-v1`, `linear-v1`, `shopify-v1`, ...).
    #[arg(long, default_value_t = false)]
    pub list_presets: bool,

    /// Scaffold a manifest from a built-in preset ID (e.g. `stripe-v1`).
    #[arg(long)]
    pub preset: Option<String>,

    /// Upstream HTTP MCP endpoint URL to introspect via `initialize` + `tools/list`.
    #[arg(long)]
    pub upstream_url: Option<String>,

    /// Optional custom HTTP headers (`Name: Value`) when introspecting `--upstream-url`.
    #[arg(long = "header")]
    pub headers: Vec<String>,

    /// Logical server name to embed in the generated `x-dryrail` manifest.
    #[arg(long, default_value = "default")]
    pub server_name: String,

    /// Output file path (writes to stdout when omitted).
    #[arg(long, short = 'o')]
    pub out: Option<PathBuf>,

    /// Timeout in milliseconds when introspecting a live stdio or HTTP MCP server.
    #[arg(long, default_value_t = 10_000)]
    pub timeout_ms: u64,

    /// Child stdio MCP command to introspect (after `--`), e.g. `-- npx -y @stripe/mcp`.
    #[arg(last = true, required = false)]
    pub command: Vec<String>,
}
