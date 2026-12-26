//! Implementation of `dryrail replay` (`run` and `validate`) for deterministic
//! Trace-to-CI regression gates with Terminal, JSON, SARIF, and PR Markdown outputs.

use crate::cli::{ReplayArgs, ReplayEngineMode, ReplayOutputFormat, ReplayRunArgs, ReplaySubcommand, ReplayValidateArgs};
use dryrail_core::cassette::{CassetteStepKind, CassetteV1, validate_cassette};
use dryrail_core::mcp::MCP_LATEST_PROTOCOL_VERSION;
use dryrail_core::policy::{PolicyConfig, ToolEffect};
use dryrail_core::redact::Redactor;
use dryrail_core::replay::{
    ReplayCaseReport, ReplayEvaluationContext, aggregate_suite, evaluate_cassette,
    format_pr_markdown, format_sarif_report, format_terminal_report, lookup_read_mock,
};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command as StdCommand, ExitCode};
use std::time::Duration;

pub async fn run_replay_command(args: ReplayArgs) -> ExitCode {
    match args.command {
        ReplaySubcommand::Validate(val_args) => run_replay_validate(&val_args),
        ReplaySubcommand::Run(run_args) => run_replay_run(&run_args).await,
    }
}

fn collect_cassette_files(paths: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let mut out = Vec::new();
    for path in paths {
        collect_recursive(path, &mut out)?;
    }
    out.sort();
    Ok(out)
}

fn collect_recursive(path: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("cannot access {}: {e}", path.display()))?;
    if meta.is_dir() {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(path)
            .map_err(|e| format!("cannot read directory {}: {e}", path.display()))?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .collect();
        entries.sort();
        for entry in entries {
            let name = entry.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if matches!(name, "node_modules" | "dist" | ".git" | "target") {
                continue;
            }
            collect_recursive(&entry, out)?;
        }
        return Ok(());
    }
    if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        out.push(path.to_path_buf());
    }
    Ok(())
}

fn load_and_verify_cassette(path: &Path) -> Result<CassetteV1, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let mut json_val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid cassette JSON {}: {e}", path.display()))?;
    let report = Redactor::default().redact_json_value(&mut json_val);
    if report.has_secrets() || report.has_pii() {
        return Err(format!(
            "cassette {} contains unredacted secrets ({}) or PII ({})",
            path.display(),
            report.secret_matches,
            report.pii_matches
        ));
    }

    let cassette: CassetteV1 = serde_json::from_value(json_val)
        .map_err(|e| format!("invalid cassette schema {}: {e}", path.display()))?;
    validate_cassette(&cassette)
        .map_err(|e| format!("invalid cassette {}: {e}", path.display()))?;

    Ok(cassette)
}

fn run_replay_validate(args: &ReplayValidateArgs) -> ExitCode {
    let files = match collect_cassette_files(&args.paths) {
        Ok(f) if !f.is_empty() => f,
        Ok(_) => {
            eprintln!("dryrail replay validate: no .dryrail-case.json files found");
            return ExitCode::from(2);
        }
        Err(msg) => {
            eprintln!("dryrail replay validate: {msg}");
            return ExitCode::from(2);
        }
    };

    let mut validated = Vec::with_capacity(files.len());
    for file in &files {
        match load_and_verify_cassette(file) {
            Ok(c) => validated.push(json!({
                "caseId": c.case_id,
                "filePath": file.display().to_string(),
                "redacted": c.redaction.redacted,
            })),
            Err(msg) => {
                eprintln!("dryrail replay validate: {msg}");
                return ExitCode::from(1);
            }
        }
    }

    println!(
        "{}",
        json!({
            "valid": true,
            "count": validated.len(),
            "cases": validated,
        })
    );
    ExitCode::SUCCESS
}

fn find_ts_replay_runner() -> Option<PathBuf> {
    if let Ok(env_path) = std::env::var("DRYRAIL_REPLAY_RUNNER") {
        let candidate = PathBuf::from(env_path);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let cwd = std::env::current_dir().ok()?;
    let rel = cwd.join("packages/replay/dist/cli.mjs");
    if rel.is_file() {
        return Some(rel);
    }
    None
}

fn delegate_to_ts_runner(runner_path: &Path, args: &ReplayRunArgs) -> Option<ExitCode> {
    let mut cmd = StdCommand::new("node");
    cmd.arg(runner_path).arg("run");
    for p in &args.paths {
        cmd.arg(p);
    }
    let fmt = match args.format {
        ReplayOutputFormat::Terminal => "terminal",
        ReplayOutputFormat::Json => "json",
        ReplayOutputFormat::Sarif => "sarif",
        ReplayOutputFormat::Markdown => "markdown",
    };
    cmd.arg("--format").arg(fmt);
    if let Some(ref p) = args.sarif_out {
        cmd.arg("--sarif-out").arg(p);
    }
    if let Some(ref p) = args.pr_summary {
        cmd.arg("--pr-summary").arg(p);
    }
    if let Some(ref p) = args.json_out {
        cmd.arg("--json-out").arg(p);
    }
    if let Some(ref gw) = args.gateway {
        cmd.arg("--gateway").arg(gw);
    }
    if let Some(ref tok) = args.gateway_token {
        cmd.arg("--gateway-token").arg(tok);
    }
    if args.fail_on_mock_miss {
        cmd.arg("--fail-on-mock-miss");
    }

    match cmd.status() {
        Ok(status) => {
            let code = status.code().unwrap_or(1);
            Some(ExitCode::from(u8::try_from(code.clamp(0, 255)).unwrap_or(1)))
        }
        Err(_) => None,
    }
}

fn emit_replay_outputs(
    suite: &dryrail_core::replay::ReplaySuiteReport,
    args: &ReplayRunArgs,
) -> Result<(), String> {
    if let Some(ref sarif_path) = args.sarif_out {
        let sarif =
            format_sarif_report(suite).map_err(|e| format!("failed building SARIF: {e}"))?;
        write_output_file(sarif_path, &sarif)?;
    }
    if let Some(ref pr_path) = args.pr_summary {
        write_output_file(pr_path, &format_pr_markdown(suite))?;
    }
    if let Some(ref json_path) = args.json_out {
        let raw = serde_json::to_string_pretty(suite)
            .map_err(|e| format!("failed serializing JSON report: {e}"))?;
        write_output_file(json_path, &format!("{raw}\n"))?;
    }
    match args.format {
        ReplayOutputFormat::Terminal => print!("{}", format_terminal_report(suite)),
        ReplayOutputFormat::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(suite).unwrap_or_else(|_| "{}".to_owned())
            );
        }
        ReplayOutputFormat::Sarif => {
            if let Ok(sarif) = format_sarif_report(suite) {
                print!("{sarif}");
            }
        }
        ReplayOutputFormat::Markdown => print!("{}", format_pr_markdown(suite)),
    }
    Ok(())
}

async fn run_replay_run(args: &ReplayRunArgs) -> ExitCode {
    if args.paths.is_empty() {
        eprintln!("dryrail replay run: provide at least one cassette file or directory");
        return ExitCode::from(2);
    }

    let should_try_ts = match args.engine {
        ReplayEngineMode::Ts => true,
        ReplayEngineMode::Auto => args.gateway.is_none(),
        ReplayEngineMode::Rust => false,
    };

    if should_try_ts {
        if let Some(runner_path) = find_ts_replay_runner()
            && let Some(code) = delegate_to_ts_runner(&runner_path, args)
        {
            return code;
        }
        if args.engine == ReplayEngineMode::Ts {
            eprintln!(
                "dryrail replay run: --engine ts requested but packages/replay/dist/cli.mjs was not found"
            );
            return ExitCode::from(2);
        }
    }

    let files = match collect_cassette_files(&args.paths) {
        Ok(f) if !f.is_empty() => f,
        Ok(_) => {
            eprintln!("dryrail replay run: no .dryrail-case.json files found");
            return ExitCode::from(2);
        }
        Err(msg) => {
            eprintln!("dryrail replay run: {msg}");
            return ExitCode::from(2);
        }
    };

    let mut case_reports = Vec::with_capacity(files.len());
    for file in &files {
        let cassette = match load_and_verify_cassette(file) {
            Ok(c) => c,
            Err(msg) => {
                eprintln!("dryrail replay run: {msg}");
                return ExitCode::from(2);
            }
        };

        let report = match run_single_case_rust(&cassette, file, args).await {
            Ok(rep) => rep,
            Err(msg) => {
                eprintln!("dryrail replay run: {msg}");
                return ExitCode::from(1);
            }
        };
        case_reports.push(report);
    }

    let suite = aggregate_suite(case_reports);
    if let Err(msg) = emit_replay_outputs(&suite, args) {
        eprintln!("dryrail replay run: {msg}");
        return ExitCode::from(2);
    }

    if suite.passed {
        ExitCode::SUCCESS
    } else {
        ExitCode::from(1)
    }
}

async fn run_single_case_rust(
    cassette: &CassetteV1,
    file: &Path,
    args: &ReplayRunArgs,
) -> Result<ReplayCaseReport, String> {
    let mut ctx = ReplayEvaluationContext {
        file_path: Some(file.display().to_string()),
        fail_on_mock_miss: args.fail_on_mock_miss,
        ..Default::default()
    };

    if let Some(ref gateway_url) = args.gateway {
        let sealed = stage_and_seal_on_gateway(
            gateway_url,
            args.gateway_token.as_deref(),
            cassette,
        )
        .await?;
        ctx.plan_hash = sealed.plan_hash;
        ctx.plan_diff_markdown = sealed.markdown;
        ctx.reversibility_classification = sealed.reversibility_classification;
    }

    evaluate_cassette(cassette, PolicyConfig::default(), ctx)
        .map_err(|e| format!("failed evaluating {}: {e}", file.display()))
}

struct SealedGatewayInfo {
    plan_hash: Option<String>,
    markdown: Option<String>,
    reversibility_classification: Option<String>,
}

fn build_gateway_http_client(base_url: &str) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
    let lower = base_url.to_ascii_lowercase();
    if lower.starts_with("http://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("http://[::1]")
    {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| format!("failed creating HTTP client: {e}"))
}

async fn stage_and_seal_on_gateway(
    base_url: &str,
    token: Option<&str>,
    cassette: &CassetteV1,
) -> Result<SealedGatewayInfo, String> {
    let base = base_url.trim_end_matches('/');
    let client = build_gateway_http_client(base)?;

    let branch_id = format!(
        "replay_{}",
        cassette
            .case_id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
            .take(48)
            .collect::<String>()
    );
    let mut create_req = client
        .post(format!("{base}/branches"))
        .json(&json!({ "id": branch_id, "mode": "shadow" }));
    if let Some(tok) = token {
        create_req = create_req.bearer_auth(tok);
    }
    let create_resp = create_req
        .send()
        .await
        .map_err(|e| format!("Gateway POST /branches failed: {e}"))?;
    if !create_resp.status().is_success() {
        let status = create_resp.status();
        let body = create_resp.text().await.unwrap_or_default();
        return Err(format!("Gateway POST /branches returned {status}: {body}"));
    }

    let server_name = cassette.source.server_name.as_deref().unwrap_or("replay");
    for step in &cassette.steps {
        if !matches!(step.kind, CassetteStepKind::ToolCall | CassetteStepKind::McpRequest) {
            continue;
        }
        let Some(ref tool_name) = step.tool_name else {
            continue;
        };
        let args = step.arguments.clone().unwrap_or_else(|| json!({}));
        let eff = step.effect.unwrap_or(ToolEffect::WriteIrreversible);
        if eff == ToolEffect::Read && lookup_read_mock(&cassette.read_mocks, tool_name, &args).is_some() {
            continue;
        }
        let rpc_body = json!({
            "jsonrpc": "2.0",
            "id": format!("replay_{}", step.seq),
            "method": "tools/call",
            "params": { "name": tool_name, "arguments": args }
        });
        let mut mcp_req = client
            .post(format!("{base}/b/{branch_id}/mcp"))
            .header("content-type", "application/json")
            .header("mcp-method", "tools/call")
            .header("mcp-name", tool_name)
            .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION)
            .header("x-dryrail-mode", "shadow")
            .header("x-dryrail-branch", &branch_id)
            .header("x-dryrail-server", server_name)
            .json(&rpc_body);
        if let Some(tok) = token {
            mcp_req = mcp_req.bearer_auth(tok);
        }
        let _ = mcp_req
            .send()
            .await
            .map_err(|e| format!("Gateway POST /b/{branch_id}/mcp failed: {e}"))?;
    }

    let mut seal_req = client.post(format!("{base}/branches/{branch_id}/seal"));
    if let Some(tok) = token {
        seal_req = seal_req.bearer_auth(tok);
    }
    let seal_resp = seal_req
        .send()
        .await
        .map_err(|e| format!("Gateway POST /branches/{branch_id}/seal failed: {e}"))?;
    if !seal_resp.status().is_success() {
        let status = seal_resp.status();
        let body = seal_resp.text().await.unwrap_or_default();
        return Err(format!("Gateway POST /branches/{branch_id}/seal returned {status}: {body}"));
    }

    let seal_json: Value = seal_resp
        .json()
        .await
        .map_err(|e| format!("failed parsing Gateway seal response: {e}"))?;

    Ok(SealedGatewayInfo {
        plan_hash: seal_json.get("hash").and_then(Value::as_str).map(ToOwned::to_owned),
        markdown: seal_json.get("markdown").and_then(Value::as_str).map(ToOwned::to_owned),
        reversibility_classification: seal_json
            .get("diff")
            .and_then(|d| d.get("reversibility"))
            .and_then(|r| r.get("classification"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    })
}

fn write_output_file(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create directory {}: {e}", parent.display()))?;
    }
    std::fs::write(path, content)
        .map_err(|e| format!("cannot write file {}: {e}", path.display()))
}
