//! Stateless MCP JSON-RPC 2.0 parsing, version negotiation, and RFC 8785-style
//! canonical JSON serialization.

use crate::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

/// Latest MCP protocol version supported by `BranchWire` / `DryRail` Gateway.
pub const MCP_LATEST_PROTOCOL_VERSION: &str = "2026-07-28";

/// All MCP protocol versions negotiated cleanly by `DryRail`.
pub const SUPPORTED_MCP_PROTOCOL_VERSIONS: &[&str] =
    &[MCP_LATEST_PROTOCOL_VERSION, "2025-11-25", "2025-03-26"];

/// Standard JSON-RPC 2.0 error code for policy/security rejections in `DryRail`.
pub const JSONRPC_POLICY_BLOCKED_CODE: i64 = -32001;
/// JSON-RPC 2.0 error code when rate limits are exceeded.
pub const JSONRPC_RATE_LIMITED_CODE: i64 = -32029;
/// JSON-RPC 2.0 error code when upstream Gateway or child transport fails.
pub const JSONRPC_UPSTREAM_ERROR_CODE: i64 = -32002;

/// Parsed JSON-RPC 2.0 request or notification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
}

/// Parsed JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonRpcErrorObject {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Parsed JSON-RPC 2.0 response envelope.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcErrorObject>,
}

/// Extracted parameters for an MCP `tools/call` invocation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCallParams {
    pub name: String,
    pub arguments: Value,
}

/// Negotiates the highest mutually supported MCP protocol version.
pub fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(candidate) = requested {
        for &supported in SUPPORTED_MCP_PROTOCOL_VERSIONS {
            if supported == candidate {
                return supported;
            }
        }
    }
    MCP_LATEST_PROTOCOL_VERSION
}

/// Parses and validates a raw JSON-RPC 2.0 request/notification line.
pub fn parse_json_rpc_request(raw: &str) -> CoreResult<JsonRpcRequest> {
    let value: Value =
        serde_json::from_str(raw).map_err(|err| CoreError::InvalidJsonRpc(err.to_string()))?;
    parse_json_rpc_request_value(value)
}

/// Validates a JSON value as a JSON-RPC 2.0 request/notification.
pub fn parse_json_rpc_request_value(value: Value) -> CoreResult<JsonRpcRequest> {
    let obj = value
        .as_object()
        .ok_or_else(|| CoreError::InvalidJsonRpc("expected JSON object".to_owned()))?;

    let jsonrpc = obj
        .get("jsonrpc")
        .and_then(Value::as_str)
        .ok_or_else(|| CoreError::InvalidJsonRpc("missing string 'jsonrpc' field".to_owned()))?;
    if jsonrpc != "2.0" {
        return Err(CoreError::InvalidJsonRpc(format!(
            "unsupported jsonrpc version '{jsonrpc}', expected '2.0'"
        )));
    }

    let method = obj
        .get("method")
        .and_then(Value::as_str)
        .ok_or_else(|| CoreError::InvalidJsonRpc("missing string 'method' field".to_owned()))?;
    if method.is_empty() {
        return Err(CoreError::InvalidJsonRpc(
            "JSON-RPC 'method' must be non-empty".to_owned(),
        ));
    }

    if let Some(id_val) = obj.get("id")
        && !(id_val.is_null() || id_val.is_string() || id_val.is_number())
    {
        return Err(CoreError::InvalidJsonRpc(
            "JSON-RPC 'id' must be string, number, or null".to_owned(),
        ));
    }

    if let Some(params_val) = obj.get("params")
        && !params_val.is_object()
    {
        return Err(CoreError::InvalidJsonRpc(
            "JSON-RPC 'params' must be an object when present".to_owned(),
        ));
    }

    serde_json::from_value::<JsonRpcRequest>(value)
        .map_err(|err| CoreError::InvalidJsonRpc(err.to_string()))
}

/// Extracts `tools/call` parameters (`name` and `arguments`).
pub fn extract_tool_call_params(req: &JsonRpcRequest) -> CoreResult<Option<ToolCallParams>> {
    if req.method != "tools/call" {
        return Ok(None);
    }

    let params = req
        .params
        .as_ref()
        .and_then(Value::as_object)
        .ok_or_else(|| {
            CoreError::InvalidJsonRpc("tools/call requires a params object".to_owned())
        })?;

    let name = params
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            CoreError::InvalidJsonRpc(
                "tools/call params.name must be a non-empty string".to_owned(),
            )
        })?
        .to_owned();

    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));

    Ok(Some(ToolCallParams { name, arguments }))
}

/// Returns the target name used for `Mcp-Name` header consistency (`tools/call`, `prompts/get`, `resources/read`, etc.).
pub fn expected_mcp_target_name(req: &JsonRpcRequest) -> Option<&str> {
    let params = req.params.as_ref()?.as_object()?;
    match req.method.as_str() {
        "tools/call" | "prompts/get" => params.get("name").and_then(Value::as_str),
        "resources/read" | "resources/subscribe" => params.get("uri").and_then(Value::as_str),
        "tasks/get" | "tasks/update" | "tasks/cancel" => {
            params.get("taskId").and_then(Value::as_str)
        }
        _ => None,
    }
}

/// Builds a JSON-RPC 2.0 success response.
pub fn json_rpc_success(id: Option<Value>, result: Value) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".to_owned(),
        id: Some(id.unwrap_or(Value::Null)),
        result: Some(result),
        error: None,
    }
}

/// Builds a JSON-RPC 2.0 error response.
pub fn json_rpc_error(
    id: Option<Value>,
    code: i64,
    message: impl Into<String>,
    data: Option<Value>,
) -> JsonRpcResponse {
    JsonRpcResponse {
        jsonrpc: "2.0".to_owned(),
        id: Some(id.unwrap_or(Value::Null)),
        result: None,
        error: Some(JsonRpcErrorObject {
            code,
            message: message.into(),
            data,
        }),
    }
}

/// Produces deterministic canonical JSON with recursively sorted object keys.
pub fn canonicalize_json(value: &Value) -> CoreResult<String> {
    let sorted = sort_json_keys(value);
    Ok(serde_json::to_string(&sorted)?)
}

/// Computes the lowercase hex SHA-256 digest of the canonical JSON representation.
pub fn sha256_canonical_hex(value: &Value) -> CoreResult<String> {
    let canonical = canonicalize_json(value)?;
    let digest = Sha256::digest(canonical.as_bytes());
    Ok(hex::encode(digest))
}

fn sort_json_keys(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sort_json_keys).collect()),
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by_key(|(a, _)| *a);
            let mut ordered = Map::with_capacity(entries.len());
            for (k, v) in entries {
                ordered.insert(k.clone(), sort_json_keys(v));
            }
            Value::Object(ordered)
        }
        _ => value.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_valid_tools_call_and_extracts_params() {
        let raw = r#"{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"stripe_refund","arguments":{"amount":500,"currency":"USD"}}}"#;
        let req = parse_json_rpc_request(raw).expect("valid request");
        assert_eq!(req.method, "tools/call");
        assert_eq!(expected_mcp_target_name(&req), Some("stripe_refund"));

        let call = extract_tool_call_params(&req)
            .expect("extract ok")
            .expect("is tools/call");
        assert_eq!(call.name, "stripe_refund");
        assert_eq!(call.arguments["amount"], json!(500));
    }

    #[test]
    fn rejects_non_2_0_jsonrpc() {
        let err = parse_json_rpc_request(r#"{"jsonrpc":"1.0","method":"ping"}"#)
            .expect_err("should fail");
        assert!(err.to_string().contains("unsupported jsonrpc version"));
    }

    #[test]
    fn canonical_hash_is_order_independent_for_object_keys() {
        let a = json!({"b": 2, "a": {"y": true, "x": [3, 1]}});
        let b = json!({"a": {"x": [3, 1], "y": true}, "b": 2});
        assert_eq!(
            canonicalize_json(&a).expect("canon a"),
            canonicalize_json(&b).expect("canon b")
        );
        assert_eq!(
            sha256_canonical_hex(&a).expect("hash a"),
            sha256_canonical_hex(&b).expect("hash b")
        );
    }

    #[test]
    fn negotiates_supported_protocol_versions() {
        assert_eq!(negotiate_protocol_version(Some("2025-11-25")), "2025-11-25");
        assert_eq!(
            negotiate_protocol_version(Some("1999-01-01")),
            MCP_LATEST_PROTOCOL_VERSION
        );
        assert_eq!(
            negotiate_protocol_version(None),
            MCP_LATEST_PROTOCOL_VERSION
        );
    }
}
