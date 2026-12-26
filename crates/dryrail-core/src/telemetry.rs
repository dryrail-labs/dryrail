//! `BridgeTrace` `@bridgetrace/edge-rum` compatible Agentic RUM event models and
//! PII-safe shape descriptors.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Event types accepted by `@bridgetrace/edge-rum` (`ingestBatchSchema`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AgenticRumEventType {
    ToolInvocationSuccess,
    ToolSchemaRejection,
    AgenticLoopDetected,
    AgenticAbandonment,
    HumanCorrectionFriction,
}

/// Agent invocation provenance matching `@bridgetrace/edge-rum` enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentSignal {
    DeclarativeAgentInvoked,
    ImperativeContext,
    Unknown,
}

/// PII-safe schema rejection issue (`schemaFieldIssueSchema`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaFieldIssue {
    pub path: String,
    pub expected: String,
    pub received_shape: String,
    pub code: String,
    pub message: String,
}

/// Sliding-window loop metrics (`loopMetrics` in `agenticRUMEventSchema`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopMetrics {
    pub consecutive_calls: usize,
    pub window_ms: u64,
    pub identical_payload_ratio: f64,
}

/// Single Agentic RUM event compatible with `POST /api/bridgetrace/rum`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgenticRumEvent {
    pub event_id: String,
    pub session_id: String,
    pub timestamp: u64,
    pub url: String,
    pub route: String,
    pub event_type: AgenticRumEventType,
    pub tool_name: String,
    pub agent_signal: AgentSignal,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_channel: Option<String>,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_rejections: Option<Vec<SchemaFieldIssue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_metrics: Option<LoopMetrics>,
}

/// Batch payload accepted by `POST /api/bridgetrace/rum` (max 100 events per batch).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RumIngestBatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_key: Option<String>,
    pub events: Vec<AgenticRumEvent>,
}

/// Produces a PII-safe shape summary for any JSON value (never leaks raw values).
pub fn shape_summary(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(_) => "boolean".to_owned(),
        Value::Number(_) => "number".to_owned(),
        Value::String(s) => format!("string(len={})", s.chars().count()),
        Value::Array(items) => format!("array(len={})", items.len()),
        Value::Object(map) => format!("object(keys={})", map.len()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shape_summary_never_leaks_raw_values() {
        assert_eq!(shape_summary(&json!("secret-value")), "string(len=12)");
        assert_eq!(shape_summary(&json!(42)), "number");
        assert_eq!(shape_summary(&json!({"a": 1, "b": 2})), "object(keys=2)");
    }

    #[test]
    fn serializes_rum_batch_using_camel_case_wire_format() {
        let batch = RumIngestBatch {
            project_key: Some("bt_pub_123".to_owned()),
            events: vec![AgenticRumEvent {
                event_id: "evt_1".to_owned(),
                session_id: "sess_1".to_owned(),
                timestamp: 1_796_256_000_000,
                url: "stdio://python/fastmcp".to_owned(),
                route: "mcp/tools/call/get_order".to_owned(),
                event_type: AgenticRumEventType::ToolInvocationSuccess,
                tool_name: "get_order".to_owned(),
                agent_signal: AgentSignal::ImperativeContext,
                source_channel: Some("dryrail-wrap-stdio".to_owned()),
                duration_ms: 4,
                schema_rejections: None,
                loop_metrics: None,
            }],
        };

        let val = serde_json::to_value(&batch).expect("serialize batch");
        assert_eq!(val["projectKey"], json!("bt_pub_123"));
        assert_eq!(
            val["events"][0]["eventType"],
            json!("TOOL_INVOCATION_SUCCESS")
        );
        assert_eq!(val["events"][0]["agentSignal"], json!("imperative-context"));
        assert_eq!(
            val["events"][0]["sourceChannel"],
            json!("dryrail-wrap-stdio")
        );
    }
}
