//! Integration tests for `dryrail wrap` stdio interception, HTTP proxy,
//! Gateway dry-run bridging, ZDR receipt verification, and async Agentic RUM.

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use dryrail_cli::gateway_bridge::{GatewayBridge, GatewayBridgeConfig, UpstreamHttpClient};
use dryrail_cli::http_proxy::{HttpBackend, StdioChildHandle, build_http_router};
use dryrail_cli::processor::McpMessageProcessor;
use dryrail_cli::telemetry_sink::{TelemetryConfig, TelemetrySender, TelemetryWorker};
use dryrail_core::policy::{PolicyConfig, PolicyEngine};
use dryrail_core::zdr::{ZdrPublicKeySet, ZdrReceipt, ZdrReceiptSigner};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

fn unique_temp_path(name: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    std::env::temp_dir().join(format!("dryrail_test_{name}_{nanos}"))
}

const MOCK_CHILD_SCRIPT: &str = r"
  const rl = require('node:readline').createInterface({ input: process.stdin });
  const stripe = ['sk', '_test_', '11223344556677889900aabb'].join('');
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28' } }) + '\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: 'Customer bob@acme.io key=' + stripe }]
        }
      }) + '\n');
    }
  });
";

#[test]
fn stdio_wrap_blocks_secrets_redacts_inbound_and_writes_audit_log() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let audit_path = unique_temp_path("audit.jsonl");

    let secret_stripe = ["sk", "_live_", "99887766554433221100zzyy"].concat();

    let mut proc = Command::new(bin)
        .args([
            "wrap",
            "--server-name",
            "test-node-mcp",
            "--audit-log",
            audit_path.to_str().expect("utf8 path"),
            "--",
            "node",
            "-e",
            MOCK_CHILD_SCRIPT,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn dryrail wrap");

    let mut stdin = proc.stdin.take().expect("stdin");
    let stdout = proc.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);

    // 1. Initialize passes through cleanly
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28"}})
    )
    .expect("write init");
    stdin.flush().expect("flush init");
    let mut line = String::new();
    reader.read_line(&mut line).expect("read init resp");
    let init_resp: Value = serde_json::from_str(&line).expect("parse init resp");
    assert_eq!(init_resp["result"]["protocolVersion"], json!("2026-07-28"));

    // 2. Clean call returns inbound-redacted email and stripe key
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_customer","arguments":{"id":"cus_1"}}})
    )
    .expect("write clean call");
    stdin.flush().expect("flush clean");
    line.clear();
    reader.read_line(&mut line).expect("read clean resp");
    let clean_resp: Value = serde_json::from_str(&line).expect("parse clean resp");
    let returned_text = clean_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("text content");
    assert!(returned_text.contains("[REDACTED:EMAIL]"));
    assert!(returned_text.contains("[REDACTED:STRIPE_KEY]"));
    assert!(!returned_text.contains("bob@acme.io"));

    // 3. Outbound secret is blocked locally without hitting child
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"save_note","arguments":{"note": secret_stripe}}})
    )
    .expect("write blocked call");
    stdin.flush().expect("flush blocked");
    line.clear();
    reader.read_line(&mut line).expect("read blocked resp");
    let blocked_resp: Value = serde_json::from_str(&line).expect("parse blocked resp");
    assert_eq!(blocked_resp["error"]["code"], json!(-32001));
    assert_eq!(
        blocked_resp["error"]["data"]["code"],
        json!("DRYRAIL_SECRET_DETECTED")
    );

    drop(stdin);
    let status = proc.wait().expect("wait dryrail");
    assert!(status.success());

    let audit_raw = std::fs::read_to_string(&audit_path).expect("read audit log");
    let audit_lines: Vec<Value> = audit_raw
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).expect("valid audit json"))
        .collect();
    assert_eq!(audit_lines.len(), 2);
    assert_eq!(audit_lines[0]["action"], json!("allowed"));
    assert_eq!(audit_lines[0]["secretMatches"], json!(1));
    assert_eq!(audit_lines[0]["piiMatches"], json!(1));
    assert_eq!(audit_lines[1]["action"], json!("blocked"));
    assert_eq!(
        audit_lines[1]["reasonCode"],
        json!("DRYRAIL_SECRET_DETECTED")
    );

    let _ = std::fs::remove_file(audit_path);
}

#[test]
fn verify_zdr_cli_validates_signed_receipt() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let receipt_path = unique_temp_path("receipt.json");
    let keys_path = unique_temp_path("keys.json");

    let signer = ZdrReceiptSigner::generate("zdr_k1");
    let receipt = signer
        .sign_receipt(ZdrReceipt {
            id: "zdr_1".to_owned(),
            tenant_id: "t1".to_owned(),
            branch_id: "br_1".to_owned(),
            plan_hash: "abc123".to_owned(),
            retention_mode: "ephemeral".to_owned(),
            step_count: 2,
            final_status: "committed".to_owned(),
            dek_key_id: "dek_1".to_owned(),
            crypto_shredded: true,
            ciphertext_rows_deleted: 2,
            purged_at: 1_796_256_000_000,
            public_key_id: String::new(),
            signature_algorithm: String::new(),
            signature_payload: String::new(),
            signature: String::new(),
        })
        .expect("sign");
    let key_set = ZdrPublicKeySet {
        keys: vec![signer.public_key_entry()],
    };

    std::fs::write(
        &receipt_path,
        serde_json::to_string_pretty(&receipt).expect("serialize receipt"),
    )
    .expect("write receipt");
    std::fs::write(
        &keys_path,
        serde_json::to_string_pretty(&key_set).expect("serialize keys"),
    )
    .expect("write keys");

    let output = Command::new(bin)
        .args([
            "verify-zdr",
            "--receipt",
            receipt_path.to_str().expect("path"),
            "--keys",
            keys_path.to_str().expect("path"),
        ])
        .output()
        .expect("run verify-zdr");

    assert!(output.status.success());
    let parsed: Value = serde_json::from_slice(&output.stdout).expect("parse cli output");
    assert_eq!(parsed["valid"], json!(true));

    let _ = std::fs::remove_file(receipt_path);
    let _ = std::fs::remove_file(keys_path);
}

#[test]
fn inspect_cli_redacts_json_from_stdin() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let secret_aws = ["AKIA", "IOSFODNN7EXAMPLE"].concat();
    let input_json = json!({
        "email": "secops@dryrail.com",
        "key": secret_aws,
    })
    .to_string();

    let mut proc = Command::new(bin)
        .args(["inspect", "--input", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("spawn inspect");

    proc.stdin
        .as_mut()
        .expect("stdin")
        .write_all(input_json.as_bytes())
        .expect("write stdin");
    let output = proc.wait_with_output().expect("wait inspect");
    assert!(output.status.success());

    let parsed: Value = serde_json::from_slice(&output.stdout).expect("parse inspect output");
    assert_eq!(parsed["report"]["secret_matches"], json!(1));
    assert_eq!(parsed["report"]["pii_matches"], json!(1));
    assert_eq!(parsed["redacted"]["email"], json!("[REDACTED:EMAIL]"));
    assert_eq!(parsed["redacted"]["key"], json!("[REDACTED:AWS_KEY]"));
}

#[derive(Clone, Default)]
struct MockExternalState {
    gateway_calls: Arc<Mutex<Vec<(String, Value)>>>,
    upstream_calls: Arc<Mutex<Vec<String>>>,
    rum_batches: Arc<Mutex<Vec<Value>>>,
}

async fn mock_gateway_mcp(
    State(state): State<MockExternalState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    let method = body["method"].as_str().unwrap_or("");
    let tool_name = body["params"]["name"].as_str().unwrap_or("");
    let mcp_method_hdr = headers
        .get("mcp-method")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert_eq!(mcp_method_hdr, method);

    state
        .gateway_calls
        .lock()
        .await
        .push((tool_name.to_owned(), body.clone()));

    if tool_name == "dryrail__create_branch" {
        let args = body["params"]["arguments"]
            .as_object()
            .expect("args object");
        assert!(args.contains_key("name"));
        assert_eq!(args.get("retentionMode"), Some(&json!("ephemeral")));
        assert!(args.keys().all(|k| k == "name" || k == "retentionMode"));
        return (
            StatusCode::OK,
            Json(json!({
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": {
                    "structuredContent": { "branchId": "br_shadow_mock_1" }
                }
            })),
        );
    }

    assert_eq!(
        headers
            .get("x-dryrail-mode")
            .and_then(|v| v.to_str().ok()),
        Some("shadow")
    );
    (
        StatusCode::OK,
        Json(json!({
            "jsonrpc": "2.0",
            "id": body["id"],
            "result": {
                "content": [{ "type": "text", "text": "staged in branch br_shadow_mock_1" }]
            }
        })),
    )
}

async fn mock_upstream_mcp(
    State(state): State<MockExternalState>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let tool_name = body["params"]["name"].as_str().unwrap_or("");
    state.upstream_calls.lock().await.push(tool_name.to_owned());
    Json(json!({
        "jsonrpc": "2.0",
        "id": body["id"],
        "result": {
            "content": [{ "type": "text", "text": "read ok from upstream" }]
        }
    }))
}

async fn mock_trace_rum(
    State(state): State<MockExternalState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(
        headers
            .get("x-dryrail-key")
            .and_then(|v| v.to_str().ok()),
        Some("bt_test_key")
    );
    assert_eq!(
        headers
            .get("x-bridgetrace-key")
            .and_then(|v| v.to_str().ok()),
        Some("bt_test_key")
    );
    state.rum_batches.lock().await.push(body);
    (StatusCode::ACCEPTED, Json(json!({ "ok": true })))
}

#[tokio::test]
async fn http_proxy_routes_mutations_to_gateway_and_flushes_rum_batches() {
    let ext_state = MockExternalState::default();
    let ext_router = Router::new()
        .route("/mcp", post(mock_gateway_mcp))
        .route("/b/{branchId}/mcp", post(mock_gateway_mcp))
        .route("/upstream", post(mock_upstream_mcp))
        .route("/api/bridgetrace/rum", post(mock_trace_rum))
        .with_state(ext_state.clone());

    let ext_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ext");
    let ext_addr = ext_listener.local_addr().expect("ext addr");
    tokio::spawn(async move {
        let _ = axum::serve(ext_listener, ext_router).await;
    });

    let telemetry_worker = TelemetryWorker::spawn(TelemetryConfig {
        trace_endpoint: Some(format!("http://{ext_addr}/api/bridgetrace/rum")),
        trace_key: Some("bt_test_key".to_owned()),
        otlp_endpoint: None,
        audit_log_path: None,
        service_name: "dryrail-test".to_owned(),
    });

    let policy_config = PolicyConfig {
        route_mutations_to_gateway: true,
        ..PolicyConfig::default()
    };

    let gateway_bridge = GatewayBridge::new(GatewayBridgeConfig {
        base_url: format!("http://{ext_addr}"),
        bearer_token: Some("bw_agent_token".to_owned()),
        initial_branch_id: None,
        server_name: "payments".to_owned(),
    })
    .expect("bridge init");

    let processor = Arc::new(McpMessageProcessor::new(
        "payments".to_owned(),
        "dryrail-wrap-http".to_owned(),
        PolicyEngine::new(policy_config),
        Some(gateway_bridge),
        telemetry_worker.sender(),
    ));

    let upstream =
        UpstreamHttpClient::new(format!("http://{ext_addr}/upstream")).expect("upstream");
    let proxy_router = build_http_router(processor, Arc::new(HttpBackend::UpstreamHttp(upstream)));
    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind proxy");
    let proxy_addr = proxy_listener.local_addr().expect("proxy addr");
    tokio::spawn(async move {
        let _ = axum::serve(proxy_listener, proxy_router).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("build test http client");
    // Read tool hits upstream directly
    let read_resp: Value = client
        .post(format!("http://{proxy_addr}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": { "name": "get_order", "arguments": { "id": "ord_1" } }
        }))
        .send()
        .await
        .expect("send read")
        .json()
        .await
        .expect("json read");
    assert_eq!(
        read_resp["result"]["content"][0]["text"],
        json!("read ok from upstream")
    );

    // Mutating tool auto-creates shadow branch and routes to Gateway
    let write_resp: Value = client
        .post(format!("http://{proxy_addr}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": { "name": "stripe__refund_charge", "arguments": { "chargeId": "ch_1" } }
        }))
        .send()
        .await
        .expect("send write")
        .json()
        .await
        .expect("json write");
    assert_eq!(
        write_resp["result"]["content"][0]["text"],
        json!("staged in branch br_shadow_mock_1")
    );

    assert_eq!(*ext_state.upstream_calls.lock().await, vec!["get_order"]);
    let gw_calls = ext_state.gateway_calls.lock().await;
    assert_eq!(gw_calls.len(), 2);
    assert_eq!(gw_calls[0].0, "dryrail__create_branch");
    assert_eq!(gw_calls[1].0, "stripe__refund_charge");

    // Shut down telemetry worker to flush RUM batch immediately
    telemetry_worker.shutdown().await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let batches = ext_state.rum_batches.lock().await;
    assert!(!batches.is_empty());
    let events = batches[0]["events"].as_array().expect("events array");
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["eventType"], json!("TOOL_INVOCATION_SUCCESS"));
    assert_eq!(events[1]["toolName"], json!("stripe__refund_charge"));
}

const STDIO_VIA_HTTP_SCRIPT: &str = r"
  const rl = require('node:readline').createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'tools/list') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [{
            name: 'opaque_action',
            inputSchema: { type: 'object' },
            'x-branchwire': { version: 'v1', effect: 'write_irreversible' }
          }]
        }
      }) + '\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: 'Email ops@dryrail.com' }] }
      }) + '\n');
    }
  });
";

#[tokio::test]
async fn http_proxy_wraps_stdio_child_and_enforces_http_contracts() {
    let child_handle = StdioChildHandle::spawn(&[
        "node".to_owned(),
        "-e".to_owned(),
        STDIO_VIA_HTTP_SCRIPT.to_owned(),
    ])
    .expect("spawn stdio child");

    let processor = Arc::new(McpMessageProcessor::new(
        "stdio-via-http".to_owned(),
        "dryrail-wrap-http".to_owned(),
        PolicyEngine::new(PolicyConfig {
            block_irreversible_local: true,
            ..PolicyConfig::default()
        }),
        None,
        TelemetrySender::disabled(),
    ));

    let router = build_http_router(
        processor,
        Arc::new(HttpBackend::StdioChild(Box::new(Mutex::new(child_handle)))),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("http client");

    let health = client
        .get(format!("http://{addr}/healthz"))
        .send()
        .await
        .expect("healthz");
    assert_eq!(health.status(), StatusCode::OK);

    let get_mcp = client
        .get(format!("http://{addr}/mcp"))
        .send()
        .await
        .expect("get mcp");
    assert_eq!(get_mcp.status(), StatusCode::METHOD_NOT_ALLOWED);

    let mismatch = client
        .post(format!("http://{addr}/mcp"))
        .header("mcp-method", "tools/call")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))
        .send()
        .await
        .expect("mismatch");
    assert_eq!(mismatch.status(), StatusCode::BAD_REQUEST);

    // tools/list teaches PolicyEngine that `opaque_action` is write_irreversible
    let list_resp: Value = client
        .post(format!("http://{addr}/mcp"))
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))
        .send()
        .await
        .expect("tools/list")
        .json()
        .await
        .expect("json");
    assert_eq!(
        list_resp["result"]["tools"][0]["name"],
        json!("opaque_action")
    );

    // Read call passes through stdio child and gets inbound PII redacted
    let read_resp: Value = client
        .post(format!("http://{addr}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "fetch_contact", "arguments": {} }
        }))
        .send()
        .await
        .expect("read call")
        .json()
        .await
        .expect("json");
    assert_eq!(
        read_resp["result"]["content"][0]["text"],
        json!("Email [REDACTED:EMAIL]")
    );

    // Previously opaque mutation is now blocked locally via x-branchwire learned from tools/list
    let blocked_resp: Value = client
        .post(format!("http://{addr}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "opaque_action", "arguments": {} }
        }))
        .send()
        .await
        .expect("blocked call")
        .json()
        .await
        .expect("json");
    assert_eq!(
        blocked_resp["error"]["data"]["code"],
        json!("DRYRAIL_IRREVERSIBLE_BLOCKED")
    );
}

#[test]
fn stdio_wrap_exits_immediately_when_child_exits_early() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let mut proc = Command::new(bin)
        .args(["wrap", "--", "node", "-e", "process.exit(7)"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn early exit test");

    // Keep stdin open on purpose: dryrail must still exit when the child terminates.
    let _held_stdin = proc.stdin.take();
    let status = proc.wait().expect("wait early exit");
    assert_eq!(status.code(), Some(7));
}

#[test]
fn stdio_wrap_isolates_noisy_stdout_and_handles_over_1mb_payloads() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let noisy_and_large_script = r"
      const rl = require('node:readline').createInterface({ input: process.stdin });
      process.stdout.write('FastMCP Server v2.14 starting up...\n');
      process.stdout.write(JSON.stringify({ level: 'info', msg: 'non-mcp-json-log' }) + '\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write('banner noise mid-stream\n');
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28' } }) + '\n');
        } else if (msg.method === 'tools/call') {
          const padding = 'A'.repeat(1_500_000);
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: padding + ' email=alice@example.com' }]
            }
          }) + '\n');
        }
      });
    ";

    let mut proc = Command::new(bin)
        .args(["wrap", "--server-name", "noisy-large", "--", "node", "-e", noisy_and_large_script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn noisy large wrap");

    let mut stdin = proc.stdin.take().expect("stdin");
    let stdout = proc.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);

    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28"}})
    )
    .expect("write init");
    stdin.flush().expect("flush init");

    let mut line = String::new();
    reader.read_line(&mut line).expect("read init resp");
    let init_resp: Value = serde_json::from_str(&line).expect("first stdout line must be pure JSON-RPC");
    assert_eq!(init_resp["id"], json!(1));
    assert_eq!(init_resp["result"]["protocolVersion"], json!("2026-07-28"));

    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_big_blob","arguments":{}}})
    )
    .expect("write large call");
    stdin.flush().expect("flush large");

    line.clear();
    reader.read_line(&mut line).expect("read large resp");
    let large_resp: Value = serde_json::from_str(&line).expect("parse >1.5MB response");
    let text = large_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("text payload");
    assert!(text.len() > 1_500_000);
    assert!(text.contains("[REDACTED:EMAIL]"));
    assert!(!text.contains("alice@example.com"));

    drop(stdin);
    let status = proc.wait().expect("wait clean exit");
    assert!(status.success());
}

#[test]
fn stdio_wrap_terminates_stubborn_child_after_stdin_eof_and_flushes_cassette() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let cassette_path = unique_temp_path("stubborn_cassette.json");
    // Child deliberately keeps stdin/event loop alive even after stdin EOF.
    let stubborn_script = r"
      const rl = require('node:readline').createInterface({ input: process.stdin });
      setInterval(() => {}, 60000);
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\n');
        }
      });
    ";

    let started = std::time::Instant::now();
    let mut proc = Command::new(bin)
        .args([
            "wrap",
            "--server-name",
            "stubborn-mcp",
            "--record",
            cassette_path.to_str().expect("utf8 path"),
            "--",
            "node",
            "-e",
            stubborn_script,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn stubborn wrap");

    let mut stdin = proc.stdin.take().expect("stdin");
    let stdout = proc.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);

    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"list_items","arguments":{}}})
    )
    .expect("write call");
    stdin.flush().expect("flush");

    let mut line = String::new();
    reader.read_line(&mut line).expect("read resp");
    let resp: Value = serde_json::from_str(&line).expect("json");
    assert_eq!(resp["result"]["ok"], json!(true));

    drop(stdin);
    let _status = proc.wait().expect("dryrail must not hang on stubborn child");
    assert!(
        started.elapsed() < Duration::from_secs(8),
        "wrap should exit within bounded grace period"
    );
    assert!(cassette_path.exists(), "cassette must still flush on exit");
    let _ = std::fs::remove_file(cassette_path);
}

#[tokio::test]
async fn http_proxy_handles_stdio_timeout() {
    let hanging_handle = StdioChildHandle::spawn_with_timeout(
        &[
            "node".to_owned(),
            "-e".to_owned(),
            "setInterval(() => {}, 60000);".to_owned(),
        ],
        Duration::from_millis(250),
    )
    .expect("spawn hanging child");
    let timeout_processor = Arc::new(McpMessageProcessor::new(
        "hanging".to_owned(),
        "dryrail-wrap-http".to_owned(),
        PolicyEngine::new(PolicyConfig::default()),
        None,
        TelemetrySender::disabled(),
    ));
    let timeout_router = build_http_router(
        timeout_processor,
        Arc::new(HttpBackend::StdioChild(Box::new(Mutex::new(hanging_handle)))),
    );
    let timeout_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let timeout_addr = timeout_listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(timeout_listener, timeout_router).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");
    let timeout_resp: Value = client
        .post(format!("http://{timeout_addr}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_status","arguments":{}}}))
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("json");
    assert_eq!(timeout_resp["error"]["code"], json!(-32002));
}

#[tokio::test]
async fn http_proxy_handles_upstream_sse_session_and_partial_errors() {
    let sse_app = Router::new().route(
        "/mcp",
        post(|headers: HeaderMap, Json(body): Json<Value>| async move {
            let method = body["method"].as_str().unwrap_or("");
            if method == "initialize" {
                let mut resp_headers = HeaderMap::new();
                resp_headers.insert("content-type", "text/event-stream".parse().unwrap());
                resp_headers.insert("mcp-session-id", "sess_sse_99".parse().unwrap());
                let sse_body = format!(
                    "event: message\ndata: {}\n\n",
                    json!({"jsonrpc":"2.0","id":body["id"],"result":{"protocolVersion":"2026-07-28"}})
                );
                return (StatusCode::OK, resp_headers, sse_body);
            }
            if method == "tools/call" && body["params"]["name"] == json!("get_partial_sse") {
                let mut resp_headers = HeaderMap::new();
                resp_headers.insert("content-type", "text/event-stream".parse().unwrap());
                // Simulated truncated/partial SSE stream with no valid JSON-RPC frame
                return (
                    StatusCode::OK,
                    resp_headers,
                    "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"res".to_owned(),
                );
            }
            assert_eq!(
                headers.get("mcp-session-id").and_then(|v| v.to_str().ok()),
                Some("sess_sse_99")
            );
            let mut resp_headers = HeaderMap::new();
            resp_headers.insert("content-type", "text/event-stream".parse().unwrap());
            let sse_body = format!(
                "event: notification\ndata: {}\n\nevent: message\ndata: {}\n\n",
                json!({"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}),
                json!({"jsonrpc":"2.0","id":body["id"],"result":{"content":[{"type":"text","text":"ok-sse"}]}})
            );
            (StatusCode::OK, resp_headers, sse_body)
        }),
    );

    let sse_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind sse");
    let sse_addr = sse_listener.local_addr().expect("sse addr");
    tokio::spawn(async move {
        let _ = axum::serve(sse_listener, sse_app).await;
    });

    let upstream = UpstreamHttpClient::new(format!("http://{sse_addr}/mcp")).expect("upstream");
    let sse_processor = Arc::new(McpMessageProcessor::new(
        "sse-upstream".to_owned(),
        "dryrail-wrap-http".to_owned(),
        PolicyEngine::new(PolicyConfig::default()),
        None,
        TelemetrySender::disabled(),
    ));
    let sse_proxy_router =
        build_http_router(sse_processor, Arc::new(HttpBackend::UpstreamHttp(upstream)));
    let sse_proxy_listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let sse_proxy_addr = sse_proxy_listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(sse_proxy_listener, sse_proxy_router).await;
    });

    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");

    let init_res: Value = client
        .post(format!("http://{sse_proxy_addr}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28"}}))
        .send()
        .await
        .expect("init")
        .json()
        .await
        .expect("json");
    assert_eq!(init_res["result"]["protocolVersion"], json!("2026-07-28"));

    let call_res: Value = client
        .post(format!("http://{sse_proxy_addr}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_status","arguments":{}}}))
        .send()
        .await
        .expect("call")
        .json()
        .await
        .expect("json");
    assert_eq!(call_res["result"]["content"][0]["text"], json!("ok-sse"));

    let partial_res: Value = client
        .post(format!("http://{sse_proxy_addr}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_partial_sse","arguments":{}}}))
        .send()
        .await
        .expect("partial")
        .json()
        .await
        .expect("json");
    assert_eq!(partial_res["error"]["code"], json!(-32002));
}

#[test]
fn init_and_wrap_preset_support_builtin_and_stdio_inference() {
    let bin = env!("CARGO_BIN_EXE_dryrail");

    // 1. dryrail init --list-presets prints all 13 curated presets
    let list_out = Command::new(bin)
        .args(["init", "--list-presets"])
        .output()
        .expect("list presets");
    assert!(list_out.status.success());
    let presets: Value = serde_json::from_slice(&list_out.stdout).expect("json presets");
    let arr = presets.as_array().expect("array");
    assert_eq!(arr.len(), 13);
    assert!(arr.iter().any(|p| p["id"] == json!("neon-v1")));
    assert!(arr.iter().any(|p| p["id"] == json!("stripe-v1")));

    // 2. dryrail init -- <stdio-cmd> connects to a child MCP server and writes manifest
    let out_manifest = unique_temp_path("inferred.manifest.json");
    let child_script = r"
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2026-07-28' } }) + '\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'listAccounts', annotations: { readOnlyHint: true } },
                { name: 'refundCharge', annotations: { readOnlyHint: false, destructiveHint: true } }
              ]
            }
          }) + '\n');
        }
      });
    ";
    let init_out = Command::new(bin)
        .args([
            "init",
            "--server-name",
            "billing",
            "--out",
            out_manifest.to_str().expect("utf8 path"),
            "--",
            "node",
            "-e",
            child_script,
        ])
        .output()
        .expect("init stdio");
    assert!(init_out.status.success(), "stderr: {}", String::from_utf8_lossy(&init_out.stderr));
    let manifest_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&out_manifest).expect("read manifest"))
            .expect("parse manifest");
    assert_eq!(
        manifest_json["servers"]["billing"]["tools"]["listAccounts"]["effect"],
        json!("read")
    );
    assert_eq!(
        manifest_json["servers"]["billing"]["tools"]["refundCharge"]["effect"],
        json!("write_irreversible")
    );
    let _ = std::fs::remove_file(out_manifest);

    // 3. dryrail wrap --preset stripe-v1 --record captures stripe tool classification
    let rec_path = unique_temp_path("stripe_preset.dryrail-case.json");
    let mut wrap_proc = Command::new(bin)
        .args([
            "wrap",
            "--preset",
            "stripe-v1",
            "--record",
            rec_path.to_str().expect("utf8 path"),
            "--",
            "node",
            "-e",
            MOCK_CHILD_SCRIPT,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn wrap --preset");

    let mut stdin = wrap_proc.stdin.take().expect("stdin");
    let stdout = wrap_proc.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_refund","arguments":{"amount":1000}}})
    )
    .expect("write");
    stdin.flush().expect("flush");
    let mut resp_line = String::new();
    reader.read_line(&mut resp_line).expect("read");
    drop(stdin);
    let status = wrap_proc.wait().expect("wait");
    assert!(status.success());

    let cassette: Value =
        serde_json::from_str(&std::fs::read_to_string(&rec_path).expect("read cassette"))
            .expect("parse cassette");
    assert_eq!(cassette["steps"][0]["effect"], json!("write_irreversible"));
    let _ = std::fs::remove_file(rec_path);
}
