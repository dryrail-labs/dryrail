//! Implementation of `dryrail trace export <sessionId>` converting Trace RUM
//! incidents (`AGENTIC_LOOP_DETECTED`, `TOOL_SCHEMA_REJECTION`) into `.dryrail-case.json`.

use crate::cli::{TraceArgs, TraceExportArgs, TraceSubcommand};
use dryrail_core::cassette::{
    CassetteReadMock, CassetteToolSpec, ReadMockMatchMode, TraceExportOptions,
    compute_read_args_hash, export_trace_session_to_cassette,
};
use dryrail_core::redact::Redactor;
use dryrail_core::telemetry::{AgenticRumEvent, RumIngestBatch};
use serde_json::{Value, json};
use std::io::Read;
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

pub async fn run_trace_command(args: TraceArgs) -> ExitCode {
    match args.command {
        TraceSubcommand::Export(export_args) => run_trace_export(&export_args).await,
    }
}

async fn run_trace_export(args: &TraceExportArgs) -> ExitCode {
    let raw_events = match load_raw_trace_input(args).await {
        Ok(raw) => raw,
        Err(msg) => {
            eprintln!("dryrail trace export: {msg}");
            return ExitCode::from(2);
        }
    };

    let events = match parse_rum_events(&raw_events) {
        Ok(ev) => ev,
        Err(msg) => {
            eprintln!("dryrail trace export: {msg}");
            return ExitCode::from(2);
        }
    };

    let tools = match args.tools {
        Some(ref path) => match load_tools_file(path) {
            Ok(list) => list,
            Err(msg) => {
                eprintln!("dryrail trace export: {msg}");
                return ExitCode::from(2);
            }
        },
        None => Vec::new(),
    };

    let read_mocks = match args.snapshots {
        Some(ref path) => match load_snapshots_file(path) {
            Ok(list) => list,
            Err(msg) => {
                eprintln!("dryrail trace export: {msg}");
                return ExitCode::from(2);
            }
        },
        None => Vec::new(),
    };

    let options = TraceExportOptions {
        case_id: None,
        title: None,
        description: None,
        server_name: args.server_name.clone(),
        prompt: None,
        tools,
        read_mocks,
        expected_plan_hash: args.expected_plan_hash.clone(),
        must_not_call: args.must_not_call.clone(),
        saga_compensation_verified: args.saga_compensation_verified.then_some(true),
    };

    let cassette =
        match export_trace_session_to_cassette(&args.session_id, &events, options, &Redactor::default()) {
            Ok(c) => c,
            Err(err) => {
                eprintln!("dryrail trace export: {err}");
                return ExitCode::from(1);
            }
        };

    let encoded = match serde_json::to_string_pretty(&cassette) {
        Ok(json_str) => format!("{json_str}\n"),
        Err(err) => {
            eprintln!("dryrail trace export: failed serializing cassette: {err}");
            return ExitCode::from(2);
        }
    };

    if let Some(ref output_path) = args.output {
        if let Some(parent) = output_path.parent()
            && !parent.as_os_str().is_empty()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            eprintln!(
                "dryrail trace export: cannot create output directory {}: {err}",
                parent.display()
            );
            return ExitCode::from(2);
        }
        if let Err(err) = std::fs::write(output_path, &encoded) {
            eprintln!(
                "dryrail trace export: failed writing {}: {err}",
                output_path.display()
            );
            return ExitCode::from(2);
        }
    } else {
        print!("{encoded}");
    }

    ExitCode::SUCCESS
}

async fn load_raw_trace_input(args: &TraceExportArgs) -> Result<String, String> {
    if let Some(ref trace_url) = args.trace_url {
        let mut client_builder = reqwest::Client::builder().timeout(Duration::from_secs(15));
        let lower = trace_url.to_ascii_lowercase();
        if lower.starts_with("http://127.0.0.1")
            || lower.starts_with("http://localhost")
            || lower.starts_with("http://[::1]")
        {
            client_builder = client_builder.no_proxy();
        }
        let client = client_builder
            .build()
            .map_err(|e| format!("failed building HTTP client: {e}"))?;
        let sep = if trace_url.contains('?') { '&' } else { '?' };
        let url = if trace_url.contains("sessionId=") {
            trace_url.clone()
        } else {
            format!("{trace_url}{sep}sessionId={}", args.session_id)
        };
        let mut req = client.get(&url);
        if let Some(ref key) = args.trace_key {
            req = req
                .header("x-dryrail-key", key)
                .header("x-bridgetrace-key", key);
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("failed querying Trace URL: {e}"))?;
        let status = resp.status();
        let body = resp
            .text()
            .await
            .map_err(|e| format!("failed reading Trace response body: {e}"))?;
        if !status.is_success() {
            return Err(format!("Trace endpoint returned HTTP {status}: {body}"));
        }
        return Ok(body);
    }

    if args.input == "-" {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("failed reading stdin: {e}"))?;
        return Ok(buf);
    }

    std::fs::read_to_string(&args.input)
        .map_err(|e| format!("cannot read input file {}: {e}", args.input))
}

pub fn parse_rum_events(raw: &str) -> Result<Vec<AgenticRumEvent>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    if let Ok(batch) = serde_json::from_str::<RumIngestBatch>(trimmed) {
        return Ok(batch.events);
    }
    if let Ok(list) = serde_json::from_str::<Vec<AgenticRumEvent>>(trimmed) {
        return Ok(list);
    }
    if let Ok(single) = serde_json::from_str::<AgenticRumEvent>(trimmed) {
        return Ok(vec![single]);
    }

    let mut events = Vec::new();
    for (idx, line) in trimmed.lines().enumerate() {
        let item = line.trim();
        if item.is_empty() {
            continue;
        }
        if let Ok(ev) = serde_json::from_str::<AgenticRumEvent>(item) {
            events.push(ev);
        } else if let Ok(batch) = serde_json::from_str::<RumIngestBatch>(item) {
            events.extend(batch.events);
        } else {
            return Err(format!("invalid Trace RUM JSON on line {}", idx + 1));
        }
    }
    Ok(events)
}

fn load_tools_file(path: &Path) -> Result<Vec<CassetteToolSpec>, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read tools file {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid tools JSON {}: {e}", path.display()))?;

    let arr = val
        .get("tools")
        .and_then(Value::as_array)
        .or_else(|| val.as_array())
        .ok_or_else(|| {
            format!(
                "tools file {} must be a JSON array or {{ \"tools\": [...] }}",
                path.display()
            )
        })?;

    let mut specs = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        let input_schema = item
            .get("inputSchema")
            .or_else(|| item.get("input_schema"))
            .cloned()
            .unwrap_or_else(|| json!({ "type": "object" }));
        specs.push(CassetteToolSpec {
            name: name.to_owned(),
            description: item
                .get("description")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            input_schema,
            annotations: item.get("annotations").cloned(),
            x_branchwire: item.get("x-branchwire").cloned(),
            x_dryrail: item.get("x-dryrail").cloned(),
        });
    }
    Ok(specs)
}

fn load_snapshots_file(path: &Path) -> Result<Vec<CassetteReadMock>, String> {
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("cannot read snapshots file {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("invalid snapshots JSON {}: {e}", path.display()))?;

    let arr = val
        .get("snapshots")
        .and_then(Value::as_array)
        .or_else(|| val.get("read_mocks").and_then(Value::as_array))
        .or_else(|| val.as_array())
        .ok_or_else(|| {
            format!(
                "snapshots file {} must be an array or {{ \"snapshots\": [...] }}",
                path.display()
            )
        })?;

    let mut mocks = Vec::with_capacity(arr.len());
    for item in arr {
        if let Ok(mock) = serde_json::from_value::<CassetteReadMock>(item.clone()) {
            mocks.push(mock);
            continue;
        }
        let Some(tool) = item.get("tool").and_then(Value::as_str) else {
            continue;
        };
        let args = item.get("args").cloned().unwrap_or_else(|| json!({}));
        let args_hash = item
            .get("argsHash")
            .or_else(|| item.get("args_hash"))
            .and_then(Value::as_str)
            .map_or_else(
                || compute_read_args_hash(&args).unwrap_or_default(),
                ToOwned::to_owned,
            );
        let response = item
            .get("result")
            .or_else(|| item.get("response"))
            .cloned()
            .unwrap_or(Value::Null);
        mocks.push(CassetteReadMock {
            server: item
                .get("server")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            tool: tool.to_owned(),
            args,
            args_hash,
            match_mode: ReadMockMatchMode::Canonical,
            response,
            captured_at: item
                .get("capturedAt")
                .or_else(|| item.get("captured_at"))
                .and_then(Value::as_u64),
        });
    }
    Ok(mocks)
}
