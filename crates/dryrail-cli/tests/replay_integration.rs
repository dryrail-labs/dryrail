//! End-to-end integration tests for `dryrail wrap --record`, `dryrail trace export`,
//! and `dryrail replay` (`validate` and `run` with SARIF/PR Markdown CI outputs).

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

fn unique_temp_dir(name: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("dryrail_replay_e2e_{name}_{nanos}"));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

const RECORDABLE_MCP_CHILD: &str = r"
  const rl = require('node:readline').createInterface({ input: process.stdin });
  const secret = ['sk', '_test_', '99887766554433221100aabb'].join('');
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
            {
              name: 'get_order',
              description: 'Read an order',
              inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
              'x-branchwire': { version: 'v1', effect: 'read', mergeable: false }
            },
            {
              name: 'refund_order',
              description: 'Refund an order',
              inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } }, required: ['order_id', 'amount'] },
              'x-branchwire': { version: 'v1', effect: 'write_compensatable', operation: 'action', mergeable: false }
            }
          ]
        }
      }) + '\n');
    } else if (msg.method === 'tools/call') {
      const name = msg.params.name;
      if (name === 'get_order') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: 'Order ord_1001 for alice@acme.io key=' + secret }],
            structuredContent: { id: 'ord_1001', refundable: true }
          }
        }) + '\n');
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { structuredContent: { status: 'refunded' } }
        }) + '\n');
      }
    }
  });
";

fn assert_replay_cli_accepts_cassette(
    bin: &str,
    cassette_path: &std::path::Path,
    dir: &std::path::Path,
) {
    let sarif_path = dir.join("report.sarif");
    let pr_path = dir.join("pr-summary.md");

    let val_out = Command::new(bin)
        .args([
            "replay",
            "validate",
            cassette_path.to_str().expect("utf8 path"),
        ])
        .output()
        .expect("run validate");
    assert!(
        val_out.status.success(),
        "validate failed: {}",
        String::from_utf8_lossy(&val_out.stderr)
    );

    let run_out = Command::new(bin)
        .args([
            "replay",
            "run",
            cassette_path.to_str().expect("utf8 path"),
            "--engine",
            "rust",
            "--sarif-out",
            sarif_path.to_str().expect("sarif"),
            "--pr-summary",
            pr_path.to_str().expect("pr"),
        ])
        .output()
        .expect("run replay rust");
    assert!(
        run_out.status.success(),
        "rust replay failed: {}",
        String::from_utf8_lossy(&run_out.stderr)
    );
    let sarif_raw = std::fs::read_to_string(&sarif_path).expect("read sarif");
    assert!(sarif_raw.contains("\"version\": \"2.1.0\""));
    assert!(
        std::fs::read_to_string(&pr_path)
            .expect("read pr")
            .contains("recorded_commerce_1")
    );

    let ts_cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/replay/dist/cli.mjs");
    if ts_cli.is_file() {
        let ts_out = Command::new(bin)
            .env("DRYRAIL_REPLAY_RUNNER", &ts_cli)
            .args([
                "replay",
                "run",
                cassette_path.to_str().expect("utf8 path"),
                "--engine",
                "ts",
            ])
            .output()
            .expect("run replay ts");
        assert!(
            ts_out.status.success(),
            "ts replay failed: {}",
            String::from_utf8_lossy(&ts_out.stderr)
        );
    }
}

#[test]
fn wrap_record_captures_redacted_cassette_and_replay_validates_and_runs_it() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let dir = unique_temp_dir("wrap_record");
    let cassette_path = dir.join("recorded.dryrail-case.json");

    let mut proc = Command::new(bin)
        .args([
            "wrap",
            "--server-name",
            "commerce",
            "--record",
            cassette_path.to_str().expect("utf8 path"),
            "--record-case-id",
            "recorded_commerce_1",
            "--",
            "node",
            "-e",
            RECORDABLE_MCP_CHILD,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn dryrail wrap --record");

    let mut stdin = proc.stdin.take().expect("stdin");
    let stdout = proc.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();

    for req in [
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28"}}),
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}),
        json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_order","arguments":{"id":"ord_1001"}}}),
        json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"refund_order","arguments":{"order_id":"ord_1001","amount":4900}}}),
    ] {
        writeln!(stdin, "{req}").expect("write rpc");
        stdin.flush().expect("flush rpc");
        line.clear();
        reader.read_line(&mut line).expect("read rpc");
    }

    drop(stdin);
    let status = proc.wait().expect("wait wrap");
    assert!(status.success());

    let recorded_raw = std::fs::read_to_string(&cassette_path).expect("read recorded cassette");
    assert!(!recorded_raw.contains("alice@acme.io"));
    assert!(!recorded_raw.contains("99887766554433221100aabb"));

    let cassette_json: Value = serde_json::from_str(&recorded_raw).expect("parse cassette");
    assert_eq!(cassette_json["schema_version"], json!("v1"));
    assert_eq!(cassette_json["redaction"]["redacted"], json!(true));
    assert_eq!(cassette_json["tools"].as_array().map(Vec::len), Some(2));
    assert_eq!(cassette_json["read_mocks"].as_array().map(Vec::len), Some(1));
    assert_eq!(cassette_json["steps"].as_array().map(Vec::len), Some(2));

    assert_replay_cli_accepts_cassette(bin, &cassette_path, &dir);

    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn trace_export_converts_loop_incident_and_replay_blocks_regression() {
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let dir = unique_temp_dir("trace_export");
    let rum_path = dir.join("trace-events.jsonl");
    let exported_path = dir.join("loop-incident.dryrail-case.json");
    let sarif_path = dir.join("incident.sarif");

    let events_jsonl = [
        json!({
            "eventId": "evt_1",
            "sessionId": "sess_loop_77",
            "timestamp": 1000,
            "url": "mcp://crm",
            "route": "mcp/tools/call/update_contact",
            "eventType": "TOOL_SCHEMA_REJECTION",
            "toolName": "update_contact",
            "agentSignal": "imperative-context",
            "durationMs": 4,
            "schemaRejections": [{
                "path": "arguments.email",
                "expected": "email",
                "receivedShape": "bob@acme.io",
                "code": "invalid_string",
                "message": "Invalid email bob@acme.io"
            }]
        })
        .to_string(),
        json!({
            "eventId": "evt_2",
            "sessionId": "sess_loop_77",
            "timestamp": 2000,
            "url": "mcp://crm",
            "route": "mcp/tools/call/update_contact",
            "eventType": "AGENTIC_LOOP_DETECTED",
            "toolName": "update_contact",
            "agentSignal": "imperative-context",
            "durationMs": 0,
            "loopMetrics": {
                "consecutiveCalls": 4,
                "windowMs": 5000,
                "identicalPayloadRatio": 1.0
            }
        })
        .to_string(),
    ]
    .join("\n");
    std::fs::write(&rum_path, format!("{events_jsonl}\n")).expect("write rum jsonl");

    let export_out = Command::new(bin)
        .args([
            "trace",
            "export",
            "sess_loop_77",
            "--input",
            rum_path.to_str().expect("rum"),
            "--output",
            exported_path.to_str().expect("out"),
            "--server-name",
            "crm",
        ])
        .output()
        .expect("run trace export");
    assert!(
        export_out.status.success(),
        "trace export failed: {}",
        String::from_utf8_lossy(&export_out.stderr)
    );

    let exported_raw = std::fs::read_to_string(&exported_path).expect("read exported");
    assert!(!exported_raw.contains("bob@acme.io"));
    let exported_json: Value = serde_json::from_str(&exported_raw).expect("parse exported");
    assert_eq!(
        exported_json["source"]["incident_type"],
        json!("AGENTIC_LOOP_DETECTED")
    );
    assert_eq!(exported_json["assertions"]["forbid_loops"], json!(true));
    assert_eq!(exported_json["assertions"]["max_schema_rejections"], json!(0));

    // Replaying the unfixed incident must exit != 0 and emit DRYRAIL004 + DRYRAIL005 in SARIF.
    let replay_out = Command::new(bin)
        .args([
            "replay",
            "run",
            exported_path.to_str().expect("exported"),
            "--engine",
            "rust",
            "--sarif-out",
            sarif_path.to_str().expect("sarif"),
        ])
        .output()
        .expect("run replay");
    assert!(!replay_out.status.success());

    let sarif_json: Value =
        serde_json::from_str(&std::fs::read_to_string(&sarif_path).expect("read sarif"))
            .expect("parse sarif");
    let results = sarif_json["runs"][0]["results"]
        .as_array()
        .expect("sarif results");
    assert!(results.iter().any(|r| r["ruleId"] == json!("DRYRAIL004")));
    assert!(results.iter().any(|r| r["ruleId"] == json!("DRYRAIL005")));

    let _ = std::fs::remove_dir_all(dir);
}

async fn spawn_mock_gateway_server() -> (
    std::net::SocketAddr,
    std::sync::Arc<tokio::sync::Mutex<Vec<String>>>,
) {
    use axum::extract::Path as AxumPath;
    use axum::routing::post;
    use axum::{Json, Router};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    let staged_tools = Arc::new(Mutex::new(Vec::<String>::new()));
    let staged_ref = Arc::clone(&staged_tools);

    let app = Router::new()
        .route(
            "/branches",
            post(|| async {
                (
                    axum::http::StatusCode::CREATED,
                    Json(json!({ "id": "replay_gw_1" })),
                )
            }),
        )
        .route(
            "/b/{branch_id}/mcp",
            post(move |AxumPath(_branch_id): AxumPath<String>, Json(body): Json<Value>| {
                let staged = Arc::clone(&staged_ref);
                async move {
                    if let Some(name) = body["params"]["name"].as_str() {
                        staged.lock().await.push(name.to_owned());
                    }
                    Json(json!({ "jsonrpc": "2.0", "id": body["id"], "result": { "ok": true } }))
                }
            }),
        )
        .route(
            "/branches/{branch_id}/seal",
            post(|| async {
                Json(json!({
                    "planId": "plan_1",
                    "hash": "a".repeat(64),
                    "markdown": "# Plan Diff",
                    "diff": { "reversibility": { "classification": "fully_compensatable" } }
                }))
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind gw");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (addr, staged_tools)
}

#[tokio::test]
async fn rust_replay_stages_mutations_against_gateway_http_and_verifies_plan_hash() {
    let (addr, staged_tools) = spawn_mock_gateway_server().await;
    let bin = env!("CARGO_BIN_EXE_dryrail");
    let dir = unique_temp_dir("gw_http_replay");
    let cassette_path = dir.join("gw.dryrail-case.json");

    let cassette = json!({
        "schema_version": "v1",
        "case_id": "gw_1",
        "title": "Gateway HTTP staging replay",
        "source": { "kind": "manual", "server_name": "commerce", "captured_at": 1000 },
        "redaction": { "redacted": true, "secret_matches": 0, "pii_matches": 0, "counts_by_rule": {} },
        "tools": [
            { "name": "get_order", "input_schema": { "type": "object" }, "x-branchwire": { "version": "v1", "effect": "read" } },
            { "name": "refund_order", "input_schema": { "type": "object" }, "x-branchwire": { "version": "v1", "effect": "write_compensatable", "compensateWith": { "tool": "cancel_refund", "args": {} } } }
        ],
        "read_mocks": [
            {
                "tool": "get_order",
                "args": { "id": "ord_1" },
                "args_hash": dryrail_core::cassette::compute_read_args_hash(&json!({"id":"ord_1"})).expect("hash"),
                "match_mode": "canonical",
                "response": { "id": "ord_1" }
            }
        ],
        "steps": [
            { "seq": 1, "kind": "tool_call", "timestamp_ms": 1001, "tool_name": "get_order", "arguments": { "id": "ord_1" }, "effect": "read" },
            { "seq": 2, "kind": "tool_call", "timestamp_ms": 1002, "tool_name": "refund_order", "arguments": { "id": "ord_1" }, "effect": "write_compensatable" }
        ],
        "assertions": {
            "must_not_call": [],
            "expected_plan_hash": "a".repeat(64),
            "max_tool_calls": 2,
            "max_schema_rejections": 0,
            "saga_compensation_verified": true,
            "forbid_loops": true
        }
    });
    std::fs::write(&cassette_path, serde_json::to_string_pretty(&cassette).expect("ser"))
        .expect("write cassette");

    let bin_str = bin.to_owned();
    let cassette_str = cassette_path.to_str().expect("path").to_owned();
    let gw_url = format!("http://{addr}");
    let out = tokio::task::spawn_blocking(move || {
        Command::new(bin_str)
            .args([
                "replay",
                "run",
                &cassette_str,
                "--engine",
                "rust",
                "--gateway",
                &gw_url,
            ])
            .output()
            .expect("run replay")
    })
    .await
    .expect("join");

    assert!(
        out.status.success(),
        "gateway replay failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    // Read tool was served from read_mocks locally; only write tool went to Gateway /b/:id/mcp!
    let staged = staged_tools.lock().await;
    assert_eq!(&*staged, &["refund_order".to_owned()]);

    let _ = std::fs::remove_dir_all(dir);
}
