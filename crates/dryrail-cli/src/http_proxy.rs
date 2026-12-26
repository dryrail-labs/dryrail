//! Local Axum HTTP MCP proxy (`POST /mcp`, `GET /healthz`) exposing either a
//! wrapped child `stdio` MCP server or an upstream HTTP MCP server.

use crate::gateway_bridge::UpstreamHttpClient;
use crate::processor::{McpMessageProcessor, OutboundAction};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use dryrail_core::mcp::{
    JSONRPC_UPSTREAM_ERROR_CODE, JsonRpcRequest, JsonRpcResponse, expected_mcp_target_name,
    json_rpc_error, parse_json_rpc_request_value,
};
use serde_json::{Value, json};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tracing::{info, warn};

/// Backend target behind the Axum HTTP MCP endpoint.
pub enum HttpBackend {
    UpstreamHttp(UpstreamHttpClient),
    StdioChild(Box<Mutex<StdioChildHandle>>),
}

fn default_stdio_timeout() -> Duration {
    std::env::var("DRYRAIL_STDIO_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .map_or_else(|| Duration::from_secs(30), Duration::from_millis)
}

/// Persistent stdio child process handle serialized per HTTP request.
pub struct StdioChildHandle {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    timeout: Duration,
}

impl StdioChildHandle {
    pub fn spawn(command: &[String]) -> Result<Self, std::io::Error> {
        Self::spawn_with_timeout(command, default_stdio_timeout())
    }

    pub fn spawn_with_timeout(
        command: &[String],
        timeout: Duration,
    ) -> Result<Self, std::io::Error> {
        let (program, args) = command.split_first().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidInput, "empty command")
        })?;

        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("failed capturing child stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("failed capturing child stdout"))?;

        Ok(Self {
            _child: child,
            stdin,
            stdout: BufReader::with_capacity(64 * 1024, stdout),
            timeout,
        })
    }

    pub async fn roundtrip(&mut self, req: &JsonRpcRequest) -> JsonRpcResponse {
        let Ok(encoded) = serde_json::to_string(req) else {
            return json_rpc_error(req.id.clone(), -32603, "Failed serializing request", None);
        };
        if self.stdin.write_all(encoded.as_bytes()).await.is_err()
            || self.stdin.write_all(b"\n").await.is_err()
            || self.stdin.flush().await.is_err()
        {
            return json_rpc_error(
                req.id.clone(),
                JSONRPC_UPSTREAM_ERROR_CODE,
                "Failed writing to wrapped child MCP server",
                None,
            );
        }

        if req.id.is_none() {
            return JsonRpcResponse {
                jsonrpc: "2.0".to_owned(),
                id: None,
                result: Some(json!({})),
                error: None,
            };
        }

        let mut line = String::new();
        let deadline = tokio::time::Instant::now() + self.timeout;
        loop {
            line.clear();
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return json_rpc_error(
                    req.id.clone(),
                    JSONRPC_UPSTREAM_ERROR_CODE,
                    format!(
                        "Timed out waiting {} ms for wrapped child MCP server response",
                        self.timeout.as_millis()
                    ),
                    None,
                );
            }
            match tokio::time::timeout(remaining, self.stdout.read_line(&mut line)).await {
                Err(_) => {
                    return json_rpc_error(
                        req.id.clone(),
                        JSONRPC_UPSTREAM_ERROR_CODE,
                        format!(
                            "Timed out waiting {} ms for wrapped child MCP server response",
                            self.timeout.as_millis()
                        ),
                        None,
                    );
                }
                Ok(Ok(0)) => {
                    return json_rpc_error(
                        req.id.clone(),
                        JSONRPC_UPSTREAM_ERROR_CODE,
                        "Wrapped child MCP server closed stdout",
                        None,
                    );
                }
                Ok(Ok(_)) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(trimmed)
                        && (resp.result.is_some() || resp.error.is_some())
                    {
                        if resp.id == req.id || resp.id.is_none() {
                            return resp;
                        }
                        continue;
                    }
                    warn!("wrapped child emitted non-response line on stdout during HTTP roundtrip; ignoring");
                }
                Ok(Err(err)) => {
                    return json_rpc_error(
                        req.id.clone(),
                        JSONRPC_UPSTREAM_ERROR_CODE,
                        format!("Failed reading child stdout: {err}"),
                        None,
                    );
                }
            }
        }
    }
}

#[derive(Clone)]
struct AppState {
    processor: Arc<McpMessageProcessor>,
    backend: Arc<HttpBackend>,
}

/// Builds the Axum router (`POST /mcp`, `GET /healthz`).
pub fn build_http_router(processor: Arc<McpMessageProcessor>, backend: Arc<HttpBackend>) -> Router {
    let state = AppState { processor, backend };
    Router::new()
        .route("/healthz", get(handle_healthz))
        .route(
            "/mcp",
            post(handle_mcp_post).get(handle_mcp_method_not_allowed),
        )
        .with_state(state)
}

/// Binds and serves the HTTP MCP proxy until shutdown signal.
pub async fn run_http_proxy(
    listen_addr: &str,
    processor: Arc<McpMessageProcessor>,
    backend: Arc<HttpBackend>,
) -> Result<(), std::io::Error> {
    let listener = TcpListener::bind(listen_addr).await?;
    info!(address = %listen_addr, "DryRail HTTP MCP proxy listening");
    let app = build_http_router(processor, backend);
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
}

async fn handle_healthz() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": "dryrail-wrap" })),
    )
}

async fn handle_mcp_method_not_allowed() -> impl IntoResponse {
    (
        StatusCode::METHOD_NOT_ALLOWED,
        [(header::ALLOW, HeaderValue::from_static("POST"))],
        Json(json!({
            "error": {
                "code": "DRYRAIL_BAD_REQUEST",
                "message": "Stateless MCP endpoint accepts POST requests only."
            }
        })),
    )
}

async fn handle_mcp_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let raw_body: Value = match serde_json::from_slice(&body) {
        Ok(val) => val,
        Err(err) => {
            return (
                StatusCode::OK,
                Json(json_rpc_error(
                    None,
                    -32700,
                    format!("Invalid JSON in MCP request body: {err}"),
                    None,
                )),
            )
                .into_response();
        }
    };

    if let Some(err_resp) = validate_envelope_headers(&headers, &raw_body) {
        return (StatusCode::BAD_REQUEST, Json(err_resp)).into_response();
    }

    let is_notification = raw_body.get("id").is_none();
    match state.processor.handle_outbound(raw_body).await {
        OutboundAction::RespondNow(resp) => (StatusCode::OK, Json(resp)).into_response(),
        OutboundAction::Forward(req) => {
            let resp = match &*state.backend {
                HttpBackend::UpstreamHttp(client) => client.forward(&req).await,
                HttpBackend::StdioChild(child_mutex) => {
                    let mut guard = child_mutex.lock().await;
                    guard.roundtrip(&req).await
                }
            };
            if is_notification && resp.error.is_none() {
                return StatusCode::ACCEPTED.into_response();
            }
            let sanitized = state.processor.handle_inbound_response(resp);
            (StatusCode::OK, Json(sanitized)).into_response()
        }
    }
}

fn validate_envelope_headers(headers: &HeaderMap, raw_body: &Value) -> Option<JsonRpcResponse> {
    let Ok(rpc) = parse_json_rpc_request_value(raw_body.clone()) else {
        return None;
    };
    if let Some(mcp_method) = headers
        .get("mcp-method")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && mcp_method != rpc.method
    {
        return Some(json_rpc_error(
            rpc.id,
            -32600,
            format!(
                "Mcp-Method header '{mcp_method}' does not match JSON-RPC method '{}'.",
                rpc.method
            ),
            None,
        ));
    }
    if let Some(mcp_name) = headers
        .get("mcp-name")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        && let Some(body_name) = expected_mcp_target_name(&rpc)
        && mcp_name != body_name
    {
        return Some(json_rpc_error(
            rpc.id.clone(),
            -32600,
            format!("Mcp-Name header '{mcp_name}' does not match JSON-RPC target '{body_name}'."),
            None,
        ));
    }
    None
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
