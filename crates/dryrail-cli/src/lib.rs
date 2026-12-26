//! Library surface of `dryrail-cli` for clean separation and integration testing.

pub mod cli;
pub mod gateway_bridge;
pub mod http_proxy;
pub mod init_cmd;
pub mod processor;
pub mod replay_cmd;
pub mod stdio_proxy;
pub mod telemetry_sink;
pub mod trace_cmd;

use crate::cli::{Cli, Command, InspectArgs, VerifyZdrArgs, WrapArgs};
use crate::gateway_bridge::{GatewayBridge, GatewayBridgeConfig, UpstreamHttpClient};
use crate::http_proxy::{HttpBackend, StdioChildHandle, run_http_proxy};
use crate::init_cmd::run_init_command;
use crate::processor::McpMessageProcessor;
use crate::replay_cmd::run_replay_command;
use crate::stdio_proxy::run_stdio_proxy;
use crate::telemetry_sink::{TelemetryConfig, TelemetryWorker};
use crate::trace_cmd::run_trace_command;
use clap::Parser;
use dryrail_core::cassette::{CassetteRecorder, CassetteSource, CassetteSourceKind};
use dryrail_core::policy::{PolicyConfig, PolicyEngine};
use dryrail_core::presets::{get_builtin_preset, render_preset_config_json};
use dryrail_core::redact::Redactor;
use dryrail_core::zdr::{ZdrPublicKeySet, ZdrReceipt, verify_zdr_receipt};
use serde_json::{Value, json};
use std::io::Read;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::Mutex;
use tracing_subscriber::EnvFilter;
use uuid::Uuid;

/// Runs the `dryrail` CLI from process arguments.
pub async fn run_cli() -> ExitCode {
    init_stderr_logging();
    let cli = Cli::parse();

    match cli.command {
        Command::Wrap(args) => run_wrap(*args).await,
        Command::VerifyZdr(args) => run_verify_zdr(&args),
        Command::Inspect(args) => run_inspect(&args),
        Command::Trace(args) => run_trace_command(args).await,
        Command::Replay(args) => run_replay_command(args).await,
        Command::Init(args) => run_init_command(args).await,
    }
}

fn init_stderr_logging() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .try_init();
}

fn load_policy_config(args: &WrapArgs) -> Result<PolicyConfig, ExitCode> {
    let mut policy_config = if let Some(ref policy_path) = args.policy {
        let raw = std::fs::read_to_string(policy_path).map_err(|err| {
            eprintln!(
                "dryrail: cannot read policy file {}: {err}",
                policy_path.display()
            );
            ExitCode::from(2)
        })?;
        serde_json::from_str::<PolicyConfig>(&raw).map_err(|err| {
            eprintln!(
                "dryrail: invalid policy file {}: {err}",
                policy_path.display()
            );
            ExitCode::from(2)
        })?
    } else {
        PolicyConfig::default()
    };

    policy_config.block_on_secret = args.block_on_secret;
    policy_config.redaction.redact_pii = args.redact_pii;
    policy_config.redact_inbound_results = args.redact_inbound;
    policy_config.redact_outbound_args = args.redact_outbound;
    if args.gateway.is_some() {
        policy_config.route_mutations_to_gateway = true;
    }
    if args.gateway_all {
        policy_config.gateway_all_tools = true;
    }
    Ok(policy_config)
}

fn resolve_http_backend(args: &WrapArgs) -> Result<Arc<HttpBackend>, ExitCode> {
    if let Some(ref upstream_url) = args.upstream_url {
        let client = UpstreamHttpClient::new(upstream_url.clone()).map_err(|err| {
            eprintln!("dryrail: invalid upstream URL: {err}");
            ExitCode::from(2)
        })?;
        return Ok(Arc::new(HttpBackend::UpstreamHttp(client)));
    }
    if !args.command.is_empty() {
        let handle = StdioChildHandle::spawn(&args.command).map_err(|err| {
            eprintln!("dryrail: failed spawning child MCP server: {err}");
            ExitCode::from(1)
        })?;
        return Ok(Arc::new(HttpBackend::StdioChild(Box::new(Mutex::new(
            handle,
        )))));
    }
    eprintln!("dryrail: --listen requires either --upstream-url or -- <command>");
    Err(ExitCode::from(2))
}

fn attach_recorder_if_requested(
    processor: McpMessageProcessor,
    args: &WrapArgs,
) -> McpMessageProcessor {
    if args.record.is_none() {
        return processor;
    }
    let kind = if args.listen.is_some() {
        CassetteSourceKind::WrapHttp
    } else {
        CassetteSourceKind::WrapStdio
    };
    let captured_at = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(u64::MAX);
    let case_id = args
        .record_case_id
        .clone()
        .unwrap_or_else(|| format!("rec_{}", Uuid::now_v7()));
    let title = args
        .record_title
        .clone()
        .unwrap_or_else(|| format!("Recorded MCP session ({})", args.server_name));
    let session_id = processor.session_id().to_owned();
    processor.with_recorder(CassetteRecorder::new(
        case_id,
        title,
        CassetteSource {
            kind,
            session_id: Some(session_id),
            server_name: Some(args.server_name.clone()),
            captured_at,
            incident_type: None,
        },
    ))
}

fn load_policy_engine(args: &WrapArgs) -> Result<PolicyEngine, ExitCode> {
    let policy_config = load_policy_config(args)?;
    let mut policy_engine = PolicyEngine::new(policy_config);
    if let Some(ref preset_id) = args.preset {
        let Some(preset) = get_builtin_preset(preset_id) else {
            eprintln!(
                "dryrail: unknown preset '{preset_id}'. Run `dryrail init --list-presets` to inspect built-in presets."
            );
            return Err(ExitCode::from(2));
        };
        let preset_value = render_preset_config_json(preset, Some(&args.server_name));
        if let Err(err) = policy_engine.ingest_branchwire_manifest_value(&preset_value) {
            eprintln!("dryrail: failed loading preset '{preset_id}': {err}");
            return Err(ExitCode::from(2));
        }
    }
    if let Some(ref manifest_path) = args.manifest {
        let raw = std::fs::read_to_string(manifest_path).map_err(|err| {
            eprintln!(
                "dryrail: cannot read manifest file {}: {err}",
                manifest_path.display()
            );
            ExitCode::from(2)
        })?;
        if let Err(err) = policy_engine.ingest_branchwire_manifest_json(&raw) {
            eprintln!(
                "dryrail: invalid x-dryrail manifest {}: {err}",
                manifest_path.display()
            );
            return Err(ExitCode::from(2));
        }
    }
    Ok(policy_engine)
}

async fn run_wrap(args: WrapArgs) -> ExitCode {
    let policy_engine = match load_policy_engine(&args) {
        Ok(engine) => engine,
        Err(code) => return code,
    };

    let gateway_bridge = match args.gateway {
        Some(ref base_url) => match GatewayBridge::new(GatewayBridgeConfig {
            base_url: base_url.clone(),
            bearer_token: args.gateway_token.clone(),
            initial_branch_id: args.gateway_branch.clone(),
            server_name: args.server_name.clone(),
        }) {
            Ok(bridge) => Some(bridge),
            Err(err) => {
                eprintln!("dryrail: failed initializing Gateway bridge: {err}");
                return ExitCode::from(2);
            }
        },
        None => None,
    };

    let source_channel = if args.listen.is_some() {
        "dryrail-wrap-http".to_owned()
    } else {
        "dryrail-wrap-stdio".to_owned()
    };

    let telemetry_worker = TelemetryWorker::spawn(TelemetryConfig {
        trace_endpoint: args.trace_endpoint.clone(),
        trace_key: args.trace_key.clone(),
        otlp_endpoint: args.otlp_endpoint.clone(),
        audit_log_path: args.audit_log.clone(),
        service_name: format!("dryrail-wrap:{}", args.server_name),
    });

    let processor = Arc::new(attach_recorder_if_requested(
        McpMessageProcessor::new(
            args.server_name.clone(),
            source_channel,
            policy_engine,
            gateway_bridge,
            telemetry_worker.sender(),
        ),
        &args,
    ));

    let exit_code = if let Some(ref listen_addr) = args.listen {
        match resolve_http_backend(&args) {
            Ok(backend) => match run_http_proxy(listen_addr, Arc::clone(&processor), backend).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(err) => {
                    eprintln!("dryrail: HTTP proxy error: {err}");
                    ExitCode::from(1)
                }
            },
            Err(code) => code,
        }
    } else if !args.command.is_empty() {
        match run_stdio_proxy(&args.command, Arc::clone(&processor)).await {
            Ok(code) => ExitCode::from(u8::try_from(code.clamp(0, 255)).unwrap_or(1)),
            Err(err) => {
                eprintln!("dryrail: stdio proxy failed: {err}");
                ExitCode::from(1)
            }
        }
    } else {
        eprintln!("dryrail: provide either -- <command> or --listen <addr>");
        ExitCode::from(2)
    };

    if let Some(ref record_path) = args.record
        && let Err(msg) = write_recorded_cassette(&processor, record_path)
    {
        eprintln!("dryrail: {msg}");
        telemetry_worker.shutdown().await;
        return ExitCode::from(1);
    }

    telemetry_worker.shutdown().await;
    exit_code
}

fn write_recorded_cassette(processor: &McpMessageProcessor, path: &Path) -> Result<(), String> {
    let Some(cassette) = processor
        .flush_recorded_cassette()
        .map_err(|e| format!("failed finalizing recorded cassette: {e}"))?
    else {
        return Ok(());
    };
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create record dir {}: {e}", parent.display()))?;
    }
    let json_text = serde_json::to_string_pretty(&cassette)
        .map_err(|e| format!("failed serializing recorded cassette: {e}"))?;
    std::fs::write(path, format!("{json_text}\n"))
        .map_err(|e| format!("failed writing cassette {}: {e}", path.display()))
}

fn run_verify_zdr(args: &VerifyZdrArgs) -> ExitCode {
    let Ok(receipt_raw) = std::fs::read_to_string(&args.receipt) else {
        eprintln!(
            "dryrail: cannot read receipt file {}",
            args.receipt.display()
        );
        return ExitCode::from(2);
    };
    let Ok(keys_raw) = std::fs::read_to_string(&args.keys) else {
        eprintln!("dryrail: cannot read keys file {}", args.keys.display());
        return ExitCode::from(2);
    };

    let receipt: ZdrReceipt = match serde_json::from_str(&receipt_raw) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("dryrail: invalid ZDR receipt JSON: {err}");
            return ExitCode::from(2);
        }
    };
    let key_set: ZdrPublicKeySet = match serde_json::from_str(&keys_raw) {
        Ok(k) => k,
        Err(err) => {
            eprintln!("dryrail: invalid ZDR public key set JSON: {err}");
            return ExitCode::from(2);
        }
    };

    let valid = verify_zdr_receipt(&receipt, &key_set);
    println!(
        "{}",
        json!({
            "valid": valid,
            "receiptId": receipt.id,
            "branchId": receipt.branch_id,
            "publicKeyId": receipt.public_key_id,
        })
    );
    if valid {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

fn run_inspect(args: &InspectArgs) -> ExitCode {
    let raw = if args.input == "-" {
        let mut buf = String::new();
        if let Err(err) = std::io::stdin().read_to_string(&mut buf) {
            eprintln!("dryrail: failed reading stdin: {err}");
            return ExitCode::from(2);
        }
        buf
    } else {
        match std::fs::read_to_string(&args.input) {
            Ok(content) => content,
            Err(err) => {
                eprintln!("dryrail: cannot read {}: {err}", args.input);
                return ExitCode::from(2);
            }
        }
    };

    let redactor = Redactor::default();
    if args.json
        && let Ok(mut val) = serde_json::from_str::<Value>(&raw)
    {
        let report = redactor.redact_json_value(&mut val);
        println!(
            "{}",
            json!({
                "report": report,
                "redacted": val,
            })
        );
        return ExitCode::SUCCESS;
    }

    let (sanitized, report) = redactor.redact_str(&raw);
    println!(
        "{}",
        json!({
            "report": report,
            "redacted": sanitized,
        })
    );
    ExitCode::SUCCESS
}
