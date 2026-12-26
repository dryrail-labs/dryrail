//! HTTP bridge connecting `dryrail wrap` to `DryRail` Gateway (`BranchWire`) for
//! transactional dry-run staging of mutating `tools/call` operations.

use dryrail_core::mcp::{
    JSONRPC_UPSTREAM_ERROR_CODE, JsonRpcRequest, JsonRpcResponse, MCP_LATEST_PROTOCOL_VERSION,
    expected_mcp_target_name, json_rpc_error,
};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;
use thiserror::Error;
use tokio::sync::Mutex;

/// Errors returned while bridging to `DryRail` Gateway or upstream HTTP MCP.
#[derive(Debug, Error)]
pub enum BridgeError {
    #[error("HTTP transport error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("Gateway returned HTTP {status}: {body}")]
    GatewayStatus { status: u16, body: String },

    #[error("Failed decoding Gateway JSON-RPC response: {0}")]
    InvalidResponse(String),
}

/// Configuration for connecting to `DryRail` Gateway (`BranchWire`).
#[derive(Debug, Clone)]
pub struct GatewayBridgeConfig {
    pub base_url: String,
    pub bearer_token: Option<String>,
    pub initial_branch_id: Option<String>,
    pub server_name: String,
}

/// Bridge client managing branch binding and ADR-0002 compliant MCP headers.
pub struct GatewayBridge {
    client: reqwest::Client,
    config: GatewayBridgeConfig,
    branch_id: Arc<Mutex<Option<String>>>,
}

fn is_loopback_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    lower.starts_with("http://127.0.0.1")
        || lower.starts_with("https://127.0.0.1")
        || lower.starts_with("http://localhost")
        || lower.starts_with("https://localhost")
        || lower.starts_with("http://[::1]")
        || lower.starts_with("https://[::1]")
}

impl GatewayBridge {
    pub fn new(config: GatewayBridgeConfig) -> Result<Self, BridgeError> {
        let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
        if is_loopback_url(&config.base_url) {
            builder = builder.no_proxy();
        }
        let client = builder.build()?;
        let initial = config.initial_branch_id.clone();
        Ok(Self {
            client,
            config,
            branch_id: Arc::new(Mutex::new(initial)),
        })
    }

    /// Forwards a `tools/call` JSON-RPC request into a shadow branch on `DryRail` Gateway.
    pub async fn forward_shadow_tool_call(&self, req: &JsonRpcRequest) -> JsonRpcResponse {
        match self.try_forward_shadow_tool_call(req).await {
            Ok(resp) => resp,
            Err(err) => json_rpc_error(
                req.id.clone(),
                JSONRPC_UPSTREAM_ERROR_CODE,
                format!("DryRail Gateway bridge failed: {err}"),
                Some(json!({ "code": "DRYRAIL_GATEWAY_BRIDGE_ERROR" })),
            ),
        }
    }

    async fn try_forward_shadow_tool_call(
        &self,
        req: &JsonRpcRequest,
    ) -> Result<JsonRpcResponse, BridgeError> {
        let branch = self.ensure_branch_id().await?;
        let base = self.config.base_url.trim_end_matches('/');
        let url = format!("{base}/b/{branch}/mcp");

        let mut builder = self
            .client
            .post(&url)
            .header("content-type", "application/json")
            .header("mcp-method", &req.method)
            .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION)
            .header("x-dryrail-mode", "shadow")
            .header("x-dryrail-branch", &branch)
            .header("x-dryrail-server", &self.config.server_name);

        if let Some(target_name) = expected_mcp_target_name(req) {
            builder = builder.header("mcp-name", target_name);
        }
        if let Some(ref token) = self.config.bearer_token {
            builder = builder.bearer_auth(token);
        }

        let resp = builder.json(req).send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(BridgeError::GatewayStatus {
                status: status.as_u16(),
                body: text,
            });
        }

        serde_json::from_str::<JsonRpcResponse>(&text)
            .map_err(|err| BridgeError::InvalidResponse(err.to_string()))
    }

    async fn ensure_branch_id(&self) -> Result<String, BridgeError> {
        let mut guard = self.branch_id.lock().await;
        if let Some(ref existing) = *guard {
            return Ok(existing.clone());
        }

        let base = self.config.base_url.trim_end_matches('/');
        let url = format!("{base}/mcp");
        let create_req = JsonRpcRequest {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!("dryrail-wrap-create-branch")),
            method: "tools/call".to_owned(),
            params: Some(json!({
                "name": "dryrail__create_branch",
                "arguments": {
                    "name": format!("dryrail-wrap:{}", self.config.server_name),
                    "retentionMode": "ephemeral"
                }
            })),
        };

        let mut builder = self
            .client
            .post(&url)
            .header("content-type", "application/json")
            .header("mcp-method", "tools/call")
            .header("mcp-name", "dryrail__create_branch")
            .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION);

        if let Some(ref token) = self.config.bearer_token {
            builder = builder.bearer_auth(token);
        }

        let resp = builder.json(&create_req).send().await?;
        let status = resp.status();
        let text = resp.text().await?;
        if !status.is_success() {
            return Err(BridgeError::GatewayStatus {
                status: status.as_u16(),
                body: text,
            });
        }

        let parsed: JsonRpcResponse = serde_json::from_str(&text)
            .map_err(|err| BridgeError::InvalidResponse(err.to_string()))?;
        if let Some(ref err) = parsed.error {
            return Err(BridgeError::InvalidResponse(format!(
                "dryrail__create_branch returned error {}: {}",
                err.code, err.message
            )));
        }
        let created_id = extract_created_branch_id(&parsed).ok_or_else(|| {
            BridgeError::InvalidResponse(
                "dryrail__create_branch did not return structuredContent.branchId".to_owned(),
            )
        })?;

        *guard = Some(created_id.clone());
        Ok(created_id)
    }
}

fn extract_created_branch_id(resp: &JsonRpcResponse) -> Option<String> {
    let result = resp.result.as_ref()?;
    result
        .get("structuredContent")
        .and_then(|sc| sc.get("branchId"))
        .and_then(Value::as_str)
        .or_else(|| result.get("branchId").and_then(Value::as_str))
        .map(ToOwned::to_owned)
}

/// Parses a JSON-RPC response from either `application/json` or `text/event-stream` (SSE).
pub(crate) fn decode_mcp_response_payload(
    raw_body: &str,
    content_type: &str,
) -> Result<JsonRpcResponse, String> {
    let trimmed = raw_body.trim();
    if trimmed.is_empty() {
        return Err("empty response body".to_owned());
    }
    let is_sse = content_type.to_ascii_lowercase().contains("text/event-stream");
    if !is_sse && (trimmed.starts_with('{') || trimmed.starts_with('[')) {
        if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(trimmed) {
            return Ok(resp);
        }
        if let Ok(arr) = serde_json::from_str::<Vec<JsonRpcResponse>>(trimmed)
            && let Some(first) = arr.into_iter().next()
        {
            return Ok(first);
        }
    }

    // Parse SSE blocks (`event: message\ndata: {...}\n\n`). Return the last JSON-RPC
    // response frame (servers may stream progress notifications prior to the final result).
    let normalized = trimmed.replace("\r\n", "\n");
    let mut last_response: Option<JsonRpcResponse> = None;
    for block in normalized.split("\n\n") {
        let mut data_lines = Vec::new();
        for line in block.lines() {
            if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start());
            }
        }
        if data_lines.is_empty() {
            continue;
        }
        let payload = data_lines.join("\n");
        let payload_trimmed = payload.trim();
        if payload_trimmed.is_empty() || payload_trimmed == "[DONE]" {
            continue;
        }
        if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(payload_trimmed)
            && (resp.result.is_some() || resp.error.is_some())
        {
            last_response = Some(resp);
        }
    }

    last_response.ok_or_else(|| {
        "no complete JSON-RPC response frame found in SSE/HTTP response".to_owned()
    })
}

fn default_upstream_timeout() -> Duration {
    std::env::var("DRYRAIL_UPSTREAM_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .filter(|&ms| ms > 0)
        .map_or_else(|| Duration::from_secs(30), Duration::from_millis)
}

/// Simple upstream HTTP MCP forwarder when wrapping a remote Streamable HTTP MCP server.
pub struct UpstreamHttpClient {
    client: reqwest::Client,
    upstream_url: String,
    session_id: Mutex<Option<String>>,
}

impl UpstreamHttpClient {
    pub fn new(upstream_url: String) -> Result<Self, BridgeError> {
        Self::with_timeout(upstream_url, default_upstream_timeout())
    }

    pub fn with_timeout(upstream_url: String, timeout: Duration) -> Result<Self, BridgeError> {
        let mut builder = reqwest::Client::builder().timeout(timeout);
        if is_loopback_url(&upstream_url) {
            builder = builder.no_proxy();
        }
        let client = builder.build()?;
        Ok(Self {
            client,
            upstream_url,
            session_id: Mutex::new(None),
        })
    }

    pub async fn forward(&self, req: &JsonRpcRequest) -> JsonRpcResponse {
        let session = {
            let guard = self.session_id.lock().await;
            guard.clone()
        };

        let mut builder = self
            .client
            .post(&self.upstream_url)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-method", &req.method)
            .header("mcp-protocol-version", MCP_LATEST_PROTOCOL_VERSION);
        if let Some(target_name) = expected_mcp_target_name(req) {
            builder = builder.header("mcp-name", target_name);
        }
        if let Some(ref sid) = session {
            builder = builder.header("mcp-session-id", sid);
        }

        match builder.json(req).send().await {
            Ok(resp) => {
                let status = resp.status();
                let content_type = resp
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                if let Some(new_sid) = resp
                    .headers()
                    .get("mcp-session-id")
                    .and_then(|v| v.to_str().ok())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let mut guard = self.session_id.lock().await;
                    *guard = Some(new_sid.to_owned());
                }

                if req.id.is_none() && status.is_success() {
                    return JsonRpcResponse {
                        jsonrpc: "2.0".to_owned(),
                        id: None,
                        result: Some(json!({})),
                        error: None,
                    };
                }

                match resp.text().await {
                    Ok(body) if status.is_success() => {
                        decode_mcp_response_payload(&body, &content_type).unwrap_or_else(|err| {
                            json_rpc_error(
                                req.id.clone(),
                                JSONRPC_UPSTREAM_ERROR_CODE,
                                format!("Upstream returned invalid JSON-RPC/SSE: {err}"),
                                None,
                            )
                        })
                    }
                    Ok(body) => json_rpc_error(
                        req.id.clone(),
                        JSONRPC_UPSTREAM_ERROR_CODE,
                        format!("Upstream HTTP {status}: {body}"),
                        None,
                    ),
                    Err(err) => json_rpc_error(
                        req.id.clone(),
                        JSONRPC_UPSTREAM_ERROR_CODE,
                        format!("Failed reading upstream response body: {err}"),
                        None,
                    ),
                }
            }
            Err(err) => json_rpc_error(
                req.id.clone(),
                JSONRPC_UPSTREAM_ERROR_CODE,
                format!("Upstream HTTP request failed: {err}"),
                None,
            ),
        }
    }
}
