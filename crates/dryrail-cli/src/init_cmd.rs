//! Implementation of `dryrail init` for scaffolding `x-dryrail` manifests from
//! curated built-in presets or live stdio/HTTP MCP servers (`tools/list`).

use crate::cli::InitArgs;
use crate::gateway_bridge::decode_mcp_response_payload;
use dryrail_core::mcp::{JsonRpcResponse, MCP_LATEST_PROTOCOL_VERSION};
use dryrail_core::presets::{
    get_builtin_preset, infer_config_from_tools_array, list_builtin_presets,
    render_preset_config_json,
};
use serde_json::{Value, json};
use std::path::Path;
use std::process::{ExitCode, Stdio};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

const MAX_PAGINATION_PAGES: usize = 20;

pub async fn run_init_command(args: InitArgs) -> ExitCode {
    if args.list_presets {
        let presets = list_builtin_presets();
        let encoded = serde_json::to_string_pretty(&presets).unwrap_or_else(|_| "[]".to_owned());
        println!("{encoded}");
        return ExitCode::SUCCESS;
    }

    if let Some(ref preset_id) = args.preset {
        let Some(preset) = get_builtin_preset(preset_id) else {
            eprintln!("dryrail init: unknown preset '{preset_id}'. Run `dryrail init --list-presets` to see available presets.");
            return ExitCode::from(2);
        };
        let server_override = (args.server_name != "default").then_some(args.server_name.as_str());
        let manifest = render_preset_config_json(preset, server_override);
        return emit_manifest_output(&manifest, args.out.as_deref());
    }

    let timeout = Duration::from_millis(args.timeout_ms.max(500));
    let tools = if let Some(ref url) = args.upstream_url {
        match fetch_http_tools_list(url, &args.headers, timeout).await {
            Ok(list) => list,
            Err(err) => {
                eprintln!("dryrail init: {err}");
                return ExitCode::from(1);
            }
        }
    } else if !args.command.is_empty() {
        match fetch_stdio_tools_list(&args.command, timeout).await {
            Ok(list) => list,
            Err(err) => {
                eprintln!("dryrail init: {err}");
                return ExitCode::from(1);
            }
        }
    } else {
        eprintln!(
            "dryrail init: specify --list-presets, --preset <id>, --upstream-url <url>, or -- <command>"
        );
        return ExitCode::from(2);
    };

    let manifest = infer_config_from_tools_array(
        &args.server_name,
        &tools,
        args.upstream_url.as_deref(),
    );
    emit_manifest_output(&manifest, args.out.as_deref())
}

fn emit_manifest_output(manifest: &Value, out_path: Option<&Path>) -> ExitCode {
    let Ok(rendered) = serde_json::to_string_pretty(manifest) else {
        eprintln!("dryrail init: failed serializing manifest JSON");
        return ExitCode::from(1);
    };
    let text = format!("{rendered}\n");
    if let Some(path) = out_path {
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
            && let Err(err) = std::fs::create_dir_all(parent)
        {
            eprintln!(
                "dryrail init: cannot create directory {}: {err}",
                parent.display()
            );
            return ExitCode::from(1);
        }
        if let Err(err) = std::fs::write(path, text) {
            eprintln!("dryrail init: cannot write {}: {err}", path.display());
            return ExitCode::from(1);
        }
        eprintln!("dryrail init: wrote x-dryrail manifest to {}", path.display());
    } else {
        print!("{text}");
    }
    ExitCode::SUCCESS
}

fn parse_header_pairs(raw_headers: &[String]) -> Result<Vec<(String, String)>, String> {
    let mut parsed = Vec::with_capacity(raw_headers.len());
    for entry in raw_headers {
        let Some((name, value)) = entry.split_once(':') else {
            return Err(format!("invalid --header '{entry}': expected 'Name: Value'"));
        };
        let key = name.trim();
        let val = value.trim();
        if key.is_empty() {
            return Err("invalid --header: empty header name".to_owned());
        }
        parsed.push((key.to_owned(), val.to_owned()));
    }
    Ok(parsed)
}

async fn fetch_http_tools_list(
    url: &str,
    raw_headers: &[String],
    timeout: Duration,
) -> Result<Vec<Value>, String> {
    let headers = parse_header_pairs(raw_headers)?;
    let client = build_http_client(url, timeout)?;
    let mut session_id: Option<String> = None;
    let mut next_id = 1_u64;

    // Try direct stateless tools/list first; fall back to full initialize handshake when needed.
    let first_page = match send_http_tools_page(&client, url, &headers, None, next_id, None).await {
        Ok(resp) if resp.error.is_none() => resp,
        _ => {
            next_id += 1;
            session_id = perform_http_initialize(&client, url, &headers, next_id).await?;
            next_id += 1;
            send_http_tools_page(&client, url, &headers, session_id.as_deref(), next_id, None)
                .await?
        }
    };

    collect_http_tool_pages(
        &client,
        url,
        &headers,
        session_id.as_deref(),
        first_page,
        &mut next_id,
    )
    .await
}

fn build_http_client(url: &str, timeout: Duration) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder().timeout(timeout);
    let lower = url.to_ascii_lowercase();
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

async fn perform_http_initialize(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    req_id: u64,
) -> Result<Option<String>, String> {
    let (init_resp, sid) = send_http_rpc(
        client,
        url,
        headers,
        None,
        json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_LATEST_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "dryrail", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
    )
    .await?;
    if let Some(err) = init_resp.error {
        return Err(format!("MCP initialize failed ({}): {}", err.code, err.message));
    }
    let _ = send_http_rpc_notification(
        client,
        url,
        headers,
        sid.as_deref(),
        json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
    )
    .await;
    Ok(sid)
}

async fn send_http_tools_page(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    session_id: Option<&str>,
    req_id: u64,
    cursor: Option<&str>,
) -> Result<JsonRpcResponse, String> {
    let params = match cursor {
        Some(c) => json!({ "cursor": c }),
        None => json!({}),
    };
    let (resp, _) = send_http_rpc(
        client,
        url,
        headers,
        session_id,
        json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "tools/list",
            "params": params
        }),
    )
    .await?;
    Ok(resp)
}

async fn collect_http_tool_pages(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    session_id: Option<&str>,
    first_page: JsonRpcResponse,
    next_id: &mut u64,
) -> Result<Vec<Value>, String> {
    let mut all_tools = Vec::new();
    let mut current = first_page;
    for _ in 0..MAX_PAGINATION_PAGES {
        if let Some(err) = current.error {
            return Err(format!("MCP tools/list failed ({}): {}", err.code, err.message));
        }
        let result = current
            .result
            .ok_or_else(|| "MCP tools/list response missing result".to_owned())?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| "MCP tools/list response missing result.tools array".to_owned())?;
        all_tools.extend(tools.iter().cloned());

        let Some(cursor) = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            break;
        };
        *next_id += 1;
        current =
            send_http_tools_page(client, url, headers, session_id, *next_id, Some(cursor)).await?;
    }
    Ok(all_tools)
}

async fn send_http_rpc(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: Value,
) -> Result<(JsonRpcResponse, Option<String>), String> {
    let mut req = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION);
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let resp = req
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("HTTP request to {url} failed: {e}"))?;
    let status = resp.status();
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let returned_sid = resp
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let raw_body = resp
        .text()
        .await
        .map_err(|e| format!("failed reading HTTP body: {e}"))?;
    if !status.is_success() {
        return Err(format!("MCP endpoint returned HTTP {status}: {raw_body}"));
    }
    let rpc = decode_mcp_response_payload(&raw_body, &content_type)?;
    Ok((rpc, returned_sid))
}

async fn send_http_rpc_notification(
    client: &reqwest::Client,
    url: &str,
    headers: &[(String, String)],
    session_id: Option<&str>,
    body: Value,
) -> Result<(), String> {
    let mut req = client
        .post(url)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION);
    if let Some(sid) = session_id {
        req = req.header("mcp-session-id", sid);
    }
    for (k, v) in headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let _ = req.json(&body).send().await;
    Ok(())
}

async fn fetch_stdio_tools_list(
    command: &[String],
    timeout: Duration,
) -> Result<Vec<Value>, String> {
    let (program, args) = command
        .split_first()
        .ok_or_else(|| "empty stdio command".to_owned())?;

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("failed spawning '{program}': {e}"))?;

    let mut child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "failed capturing child stdin".to_owned())?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "failed capturing child stdout".to_owned())?;
    let mut reader = BufReader::with_capacity(64 * 1024, child_stdout).lines();

    let result = tokio::time::timeout(
        timeout,
        run_stdio_handshake_and_list(&mut child_stdin, &mut reader),
    )
    .await;

    drop(child_stdin);
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;

    match result {
        Ok(inner) => inner,
        Err(_) => Err(format!(
            "timed out after {} ms waiting for stdio MCP tools/list",
            timeout.as_millis()
        )),
    }
}

async fn run_stdio_handshake_and_list(
    child_stdin: &mut tokio::process::ChildStdin,
    reader: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
) -> Result<Vec<Value>, String> {
    write_ndjson_line(
        child_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": MCP_LATEST_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "dryrail", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
    )
    .await?;

    let init_resp = read_matching_response(reader, &json!(1)).await?;
    if let Some(err) = init_resp.error {
        return Err(format!(
            "MCP stdio initialize failed ({}): {}",
            err.code, err.message
        ));
    }

    write_ndjson_line(
        child_stdin,
        &json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
    )
    .await?;

    let mut all_tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_PAGINATION_PAGES {
        let req_id = 2 + page as u64;
        let params = match cursor {
            Some(ref cur) => json!({ "cursor": cur }),
            None => json!({}),
        };
        write_ndjson_line(
            child_stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/list",
                "params": params
            }),
        )
        .await?;

        let resp = read_matching_response(reader, &json!(req_id)).await?;
        if let Some(err) = resp.error {
            return Err(format!(
                "MCP stdio tools/list failed ({}): {}",
                err.code, err.message
            ));
        }
        let result = resp
            .result
            .ok_or_else(|| "MCP stdio tools/list missing result".to_owned())?;
        let tools = result
            .get("tools")
            .and_then(Value::as_array)
            .ok_or_else(|| "MCP stdio tools/list missing result.tools array".to_owned())?;
        all_tools.extend(tools.iter().cloned());

        cursor = result
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    Ok(all_tools)
}

async fn write_ndjson_line(
    stdin: &mut tokio::process::ChildStdin,
    payload: &Value,
) -> Result<(), String> {
    let line = serde_json::to_string(payload).map_err(|e| e.to_string())?;
    stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("failed writing to child stdin: {e}"))?;
    stdin
        .write_all(b"\n")
        .await
        .map_err(|e| format!("failed writing newline to child stdin: {e}"))?;
    stdin
        .flush()
        .await
        .map_err(|e| format!("failed flushing child stdin: {e}"))?;
    Ok(())
}

async fn read_matching_response(
    reader: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    expected_id: &Value,
) -> Result<JsonRpcResponse, String> {
    while let Some(line) = reader
        .next_line()
        .await
        .map_err(|e| format!("failed reading child stdout: {e}"))?
    {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(trimmed)
            && (resp.result.is_some() || resp.error.is_some())
            && resp.id.as_ref() == Some(expected_id)
        {
            return Ok(resp);
        }
    }
    Err("child stdio MCP server closed stdout before responding".to_owned())
}
