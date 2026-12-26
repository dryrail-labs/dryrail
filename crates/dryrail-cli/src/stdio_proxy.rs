//! Asynchronous stdio NDJSON MCP proxy wrapping any local child MCP server
//! (Python, Node, Go, Rust) with zero code changes.

use crate::processor::{McpMessageProcessor, OutboundAction};
use dryrail_core::mcp::{JsonRpcResponse, json_rpc_error};
use serde_json::Value;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::{debug, error, warn};

const OUTBOUND_LINE_CAPACITY: usize = 256;
const IO_BUFFER_CAPACITY: usize = 64 * 1024;
const CHILD_EOF_GRACE_TIMEOUT: Duration = Duration::from_secs(2);

/// Spawns the wrapped child MCP command and runs bidirectional JSON-RPC interception.
pub async fn run_stdio_proxy(
    command: &[String],
    processor: Arc<McpMessageProcessor>,
) -> Result<i32, std::io::Error> {
    let (program, args) = command
        .split_first()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "empty command"))?;

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()?;

    let child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| std::io::Error::other("failed capturing child stdin"))?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| std::io::Error::other("failed capturing child stdout"))?;

    let (to_client_tx, to_client_rx) = mpsc::channel::<String>(OUTBOUND_LINE_CAPACITY);
    let (to_child_tx, to_child_rx) = mpsc::channel::<String>(OUTBOUND_LINE_CAPACITY);

    let client_writer = spawn_stdout_writer(to_client_rx);
    let child_writer = spawn_child_stdin_writer(child_stdin, to_child_rx);
    let mut stdin_reader =
        spawn_stdin_pump(Arc::clone(&processor), to_child_tx, to_client_tx.clone());
    let mut child_stdout_reader = spawn_child_stdout_pump(processor, child_stdout, to_client_tx);

    let mut force_kill_child = false;
    tokio::select! {
        _ = &mut stdin_reader => {
            // Client closed stdin: `to_child_tx` was dropped inside `stdin_reader`,
            // closing child stdin once buffered lines flush. Wait with a bounded grace
            // period so stubborn subprocesses (e.g. npx/uvx) never hang on exit.
            if tokio::time::timeout(CHILD_EOF_GRACE_TIMEOUT, &mut child_stdout_reader)
                .await
                .is_err()
            {
                debug!("child stdout did not close within grace window after stdin EOF; terminating child");
                child_stdout_reader.abort();
                force_kill_child = true;
            }
        }
        _ = &mut child_stdout_reader => {
            // Child closed stdout / exited early: abort stdin pump so we never hang.
            stdin_reader.abort();
        }
        () = shutdown_signal() => {
            debug!("shutdown signal received; terminating wrapped child");
            stdin_reader.abort();
            child_stdout_reader.abort();
            force_kill_child = true;
        }
    }

    if force_kill_child {
        let _ = child.start_kill();
    }
    let _ = child_writer.await;
    let _ = client_writer.await;

    let status = match tokio::time::timeout(CHILD_EOF_GRACE_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => status,
        Ok(Err(err)) => {
            error!(error = %err, "failed awaiting wrapped child process");
            return Err(err);
        }
        Err(_) => {
            let _ = child.kill().await;
            return Ok(1);
        }
    };

    Ok(status.code().unwrap_or(0))
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut sigterm =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                .expect("SIGTERM signal handler must register");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn spawn_stdout_writer(mut rx: mpsc::Receiver<String>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(line) = rx.recv().await {
            if stdout.write_all(line.as_bytes()).await.is_err()
                || stdout.write_all(b"\n").await.is_err()
                || stdout.flush().await.is_err()
            {
                break;
            }
        }
    })
}

fn spawn_child_stdin_writer(
    mut child_stdin: ChildStdin,
    mut rx: mpsc::Receiver<String>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if child_stdin.write_all(line.as_bytes()).await.is_err()
                || child_stdin.write_all(b"\n").await.is_err()
                || child_stdin.flush().await.is_err()
            {
                break;
            }
        }
    })
}

async fn dispatch_outbound_item(
    processor: &McpMessageProcessor,
    raw_value: Value,
    to_child_tx: &mpsc::Sender<String>,
    to_client_tx: &mpsc::Sender<String>,
) -> bool {
    match processor.handle_outbound(raw_value).await {
        OutboundAction::Forward(req) => {
            if let Ok(encoded) = serde_json::to_string(&req)
                && to_child_tx.send(encoded).await.is_err()
            {
                return false;
            }
        }
        OutboundAction::RespondNow(resp) => {
            if let Ok(encoded) = serde_json::to_string(&resp)
                && to_client_tx.send(encoded).await.is_err()
            {
                return false;
            }
        }
    }
    true
}

fn spawn_stdin_pump(
    processor: Arc<McpMessageProcessor>,
    to_child_tx: mpsc::Sender<String>,
    to_client_tx: mpsc::Sender<String>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::with_capacity(IO_BUFFER_CAPACITY, tokio::io::stdin()).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            let raw_value: Value = match serde_json::from_str(trimmed) {
                Ok(val) => val,
                Err(err) => {
                    let err_resp = json_rpc_error(
                        None,
                        -32700,
                        format!("Malformed JSON-RPC input: {err}"),
                        None,
                    );
                    if let Ok(encoded) = serde_json::to_string(&err_resp) {
                        let _ = to_client_tx.send(encoded).await;
                    }
                    continue;
                }
            };

            if let Value::Array(items) = raw_value {
                for item in items {
                    if !dispatch_outbound_item(&processor, item, &to_child_tx, &to_client_tx).await
                    {
                        return;
                    }
                }
            } else if !dispatch_outbound_item(&processor, raw_value, &to_child_tx, &to_client_tx)
                .await
            {
                break;
            }
        }
        debug!("client stdin EOF reached");
    })
}

fn is_json_rpc_envelope(val: &Value) -> bool {
    val.as_object()
        .and_then(|obj| obj.get("jsonrpc"))
        .and_then(Value::as_str)
        == Some("2.0")
}

fn process_child_stdout_line(processor: &McpMessageProcessor, trimmed: &str) -> Option<String> {
    if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(trimmed)
        && resp.jsonrpc == "2.0"
        && (resp.result.is_some() || resp.error.is_some() || resp.id.is_some())
    {
        let sanitized = processor.handle_inbound_response(resp);
        return serde_json::to_string(&sanitized).ok();
    }

    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for mut item in items {
                if !is_json_rpc_envelope(&item) {
                    continue;
                }
                if let Ok(resp) = serde_json::from_value::<JsonRpcResponse>(item.clone())
                    && (resp.result.is_some() || resp.error.is_some())
                {
                    let sanitized = processor.handle_inbound_response(resp);
                    if let Ok(val) = serde_json::to_value(sanitized) {
                        out.push(val);
                    }
                } else {
                    let _ = processor.sanitize_notification_value(&mut item);
                    out.push(item);
                }
            }
            if out.is_empty() {
                warn!("child emitted JSON array without valid JSON-RPC 2.0 envelopes on stdout; isolating from MCP stream");
                None
            } else {
                serde_json::to_string(&out).ok()
            }
        }
        Ok(mut val) if is_json_rpc_envelope(&val) => {
            let _ = processor.sanitize_notification_value(&mut val);
            serde_json::to_string(&val).ok()
        }
        Ok(_) | Err(_) => {
            // Isolate noisy stdout logs (banners, print/console.log, non-MCP JSON logs)
            // from the MCP client's JSON-RPC stdout channel.
            warn!("child emitted non-JSON-RPC line on stdout; isolating from MCP client stream");
            None
        }
    }
}

fn spawn_child_stdout_pump(
    processor: Arc<McpMessageProcessor>,
    child_stdout: ChildStdout,
    to_client_tx: mpsc::Sender<String>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::with_capacity(IO_BUFFER_CAPACITY, child_stdout).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }

            if let Some(encoded) = process_child_stdout_line(&processor, trimmed)
                && to_client_tx.send(encoded).await.is_err()
            {
                break;
            }
        }
        debug!("child stdout EOF reached");
    })
}
