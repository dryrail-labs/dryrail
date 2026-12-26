//! Neutral, PII-free Cassette v1 schema, Trace-to-Case exporter, and
//! in-memory session recorder for deterministic Trace-to-CI regression replay.

use crate::mcp::{canonicalize_json, sha256_canonical_hex};
use crate::policy::ToolEffect;
use crate::redact::{RedactionReport, Redactor};
use crate::telemetry::{AgenticRumEvent, AgenticRumEventType, LoopMetrics, SchemaFieldIssue};
use crate::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

/// Canonical neutral schema version for `.dryrail-case.json` files.
pub const CASSETTE_SCHEMA_VERSION: &str = "v1";

/// Provenance kind for a recorded or exported cassette.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CassetteSourceKind {
    WrapStdio,
    WrapHttp,
    TraceExport,
    Manual,
}

/// Origin metadata recorded inside a cassette (free of raw credentials/PII).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CassetteSource {
    pub kind: CassetteSourceKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
    pub captured_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incident_type: Option<String>,
}

/// Summary of `Redactor` passes applied before persisting the cassette to Git.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CassetteRedactionSummary {
    pub redacted: bool,
    pub secret_matches: usize,
    pub pii_matches: usize,
    pub counts_by_rule: BTreeMap<String, usize>,
}

impl CassetteRedactionSummary {
    fn absorb(&mut self, report: &RedactionReport) {
        self.secret_matches += report.secret_matches;
        self.pii_matches += report.pii_matches;
        for (rule, count) in &report.counts_by_rule {
            *self.counts_by_rule.entry(rule.clone()).or_insert(0) += count;
        }
    }
}

/// Optional agent prompt/model metadata for candidate re-evaluation in CI.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CassettePrompt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system: Option<String>,
    pub user: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
}

/// Tool definition captured from MCP `tools/list`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CassetteToolSpec {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default = "default_object_schema")]
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "x-branchwire")]
    pub x_branchwire: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "x-dryrail")]
    pub x_dryrail: Option<Value>,
}

fn default_object_schema() -> Value {
    json!({ "type": "object" })
}

/// Matching strategy for frozen read responses during deterministic replay.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadMockMatchMode {
    #[default]
    Canonical,
    Exact,
    Subset,
    ToolOnly,
}

/// Frozen response for a read tool invocation (`SnapshotReadCache`-compatible).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CassetteReadMock {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    pub tool: String,
    #[serde(default = "default_empty_object")]
    pub args: Value,
    pub args_hash: String,
    #[serde(default)]
    pub match_mode: ReadMockMatchMode,
    pub response: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub captured_at: Option<u64>,
}

fn default_empty_object() -> Value {
    json!({})
}

/// Kind of recorded step or telemetry event in a cassette timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CassetteStepKind {
    McpRequest,
    ToolCall,
    RumEvent,
    HumanCorrection,
}

/// Ordered step or RUM event inside a `.dryrail-case.json` cassette.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CassetteStep {
    pub seq: usize,
    pub kind: CassetteStepKind,
    pub timestamp_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effect: Option<ToolEffect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rum_event_type: Option<AgenticRumEventType>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema_rejections: Option<Vec<SchemaFieldIssue>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_metrics: Option<LoopMetrics>,
}

/// Deterministic execution invariants evaluated in CI (zero LLM-as-a-judge prose).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CassetteAssertions {
    pub must_not_call: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_plan_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_schema_rejections: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saga_compensation_verified: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub forbid_loops: Option<bool>,
}

/// Canonical `.dryrail-case.json` v1 regression cassette.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CassetteV1 {
    pub schema_version: String,
    pub case_id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub source: CassetteSource,
    #[serde(default)]
    pub redaction: CassetteRedactionSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<CassettePrompt>,
    #[serde(default)]
    pub tools: Vec<CassetteToolSpec>,
    #[serde(default)]
    pub read_mocks: Vec<CassetteReadMock>,
    #[serde(default)]
    pub steps: Vec<CassetteStep>,
    #[serde(default)]
    pub assertions: CassetteAssertions,
}

/// Computes the deterministic canonical SHA-256 hash of tool arguments.
pub fn compute_read_args_hash(args: &Value) -> CoreResult<String> {
    sha256_canonical_hex(args)
}

/// Passes all mutable text and JSON payloads in a `CassetteV1` through `Redactor`,
/// ensuring zero secrets or PII can ever be persisted to Git.
pub fn redact_cassette(cassette: &mut CassetteV1, redactor: &Redactor) -> CoreResult<RedactionReport> {
    let mut total = RedactionReport::default();

    let (title, r) = redactor.redact_str(&cassette.title);
    cassette.title = title;
    total.merge(&r);

    if let Some(ref mut desc) = cassette.description {
        let (clean, r) = redactor.redact_str(desc);
        *desc = clean;
        total.merge(&r);
    }

    if let Some(ref mut server_name) = cassette.source.server_name {
        let (clean, r) = redactor.redact_str(server_name);
        *server_name = clean;
        total.merge(&r);
    }

    if let Some(ref mut prompt) = cassette.prompt {
        if let Some(ref mut sys) = prompt.system {
            let (clean, r) = redactor.redact_str(sys);
            *sys = clean;
            total.merge(&r);
        }
        let (clean_user, r) = redactor.redact_str(&prompt.user);
        prompt.user = clean_user;
        total.merge(&r);
    }

    for tool in &mut cassette.tools {
        if let Some(ref mut desc) = tool.description {
            let (clean, r) = redactor.redact_str(desc);
            *desc = clean;
            total.merge(&r);
        }
        total.merge(&redactor.redact_json_value(&mut tool.input_schema));
        if let Some(ref mut ann) = tool.annotations {
            total.merge(&redactor.redact_json_value(ann));
        }
    }

    for mock in &mut cassette.read_mocks {
        let args_report = redactor.redact_json_value(&mut mock.args);
        if args_report.total_matches > 0 || mock.args_hash.is_empty() {
            mock.args_hash = compute_read_args_hash(&mock.args)?;
        }
        total.merge(&args_report);
        total.merge(&redactor.redact_json_value(&mut mock.response));
    }

    for step in &mut cassette.steps {
        if let Some(ref mut args) = step.arguments {
            total.merge(&redactor.redact_json_value(args));
        }
        if let Some(ref mut resp) = step.response {
            total.merge(&redactor.redact_json_value(resp));
        }
        if let Some(ref mut issues) = step.schema_rejections {
            for issue in issues {
                let (clean_msg, r1) = redactor.redact_str(&issue.message);
                issue.message = clean_msg;
                total.merge(&r1);
                let (clean_shape, r2) = redactor.redact_str(&issue.received_shape);
                issue.received_shape = clean_shape;
                total.merge(&r2);
            }
        }
    }

    cassette.redaction.redacted = true;
    cassette.redaction.absorb(&total);
    Ok(total)
}

/// Validates structural and safety invariants of a `CassetteV1`.
pub fn validate_cassette(cassette: &CassetteV1) -> CoreResult<()> {
    if cassette.schema_version != CASSETTE_SCHEMA_VERSION {
        return Err(CoreError::InvalidCassette(format!(
            "unsupported schema_version '{}', expected '{}'",
            cassette.schema_version, CASSETTE_SCHEMA_VERSION
        )));
    }
    if cassette.case_id.trim().is_empty() {
        return Err(CoreError::InvalidCassette(
            "case_id must be non-empty".to_owned(),
        ));
    }
    if cassette.title.trim().is_empty() {
        return Err(CoreError::InvalidCassette(
            "title must be non-empty".to_owned(),
        ));
    }
    if !cassette.redaction.redacted {
        return Err(CoreError::InvalidCassette(
            "cassette must pass through Redactor (redaction.redacted = true) before serialization"
                .to_owned(),
        ));
    }

    let mut seen_seq = BTreeSet::new();
    for step in &cassette.steps {
        if !seen_seq.insert(step.seq) {
            return Err(CoreError::InvalidCassette(format!(
                "duplicate step seq {}",
                step.seq
            )));
        }
    }

    for mock in &cassette.read_mocks {
        if mock.tool.trim().is_empty() {
            return Err(CoreError::InvalidCassette(
                "read_mocks[].tool must be non-empty".to_owned(),
            ));
        }
        if mock.args_hash.trim().is_empty() {
            return Err(CoreError::InvalidCassette(format!(
                "read_mocks for tool '{}' is missing args_hash",
                mock.tool
            )));
        }
    }

    Ok(())
}

/// Serializes a `CassetteV1` into deterministic RFC 8785-style canonical JSON.
pub fn canonicalize_cassette(cassette: &CassetteV1) -> CoreResult<String> {
    validate_cassette(cassette)?;
    let value = serde_json::to_value(cassette)?;
    canonicalize_json(&value)
}

/// Computes the lowercase hex SHA-256 digest of the canonicalized cassette.
pub fn cassette_sha256(cassette: &CassetteV1) -> CoreResult<String> {
    validate_cassette(cassette)?;
    let value = serde_json::to_value(cassette)?;
    sha256_canonical_hex(&value)
}

/// Stateful recorder used by `dryrail wrap --record <file>` to capture an MCP session
/// directly as a PII-free `.dryrail-case.json` v1 cassette.
#[derive(Debug)]
pub struct CassetteRecorder {
    case_id: String,
    title: String,
    source: CassetteSource,
    tools: BTreeMap<String, CassetteToolSpec>,
    read_mocks: Vec<CassetteReadMock>,
    seen_mock_keys: BTreeSet<(Option<String>, String, String)>,
    steps: Vec<CassetteStep>,
    next_seq: usize,
    schema_rejections_seen: usize,
    loops_seen: usize,
}

impl CassetteRecorder {
    pub fn new(
        case_id: impl Into<String>,
        title: impl Into<String>,
        source: CassetteSource,
    ) -> Self {
        Self {
            case_id: case_id.into(),
            title: title.into(),
            source,
            tools: BTreeMap::new(),
            read_mocks: Vec::new(),
            seen_mock_keys: BTreeSet::new(),
            steps: Vec::new(),
            next_seq: 1,
            schema_rejections_seen: 0,
            loops_seen: 0,
        }
    }

    /// Extracts and stores tool schemas from a JSON-RPC `tools/list` result object.
    pub fn record_tools_list(&mut self, result: &Value) {
        let Some(tools_arr) = result.get("tools").and_then(Value::as_array) else {
            return;
        };
        for item in tools_arr {
            let Some(name) = item.get("name").and_then(Value::as_str) else {
                continue;
            };
            if name.trim().is_empty() {
                continue;
            }
            let spec = CassetteToolSpec {
                name: name.to_owned(),
                description: item
                    .get("description")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                input_schema: item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(default_object_schema),
                annotations: item.get("annotations").cloned(),
                x_branchwire: item.get("x-branchwire").cloned(),
                x_dryrail: item.get("x-dryrail").cloned(),
            };
            self.tools.insert(name.to_owned(), spec);
        }
    }

    /// Records a completed or blocked `tools/call` step and freezes `read_mocks` for successful reads.
    #[allow(clippy::too_many_arguments)]
    pub fn record_tool_call(
        &mut self,
        tool_name: &str,
        arguments: &Value,
        effect: ToolEffect,
        response: &Value,
        is_error: bool,
        timestamp_ms: u64,
        schema_rejections: Option<Vec<SchemaFieldIssue>>,
        loop_metrics: Option<LoopMetrics>,
    ) {
        if let Some(ref issues) = schema_rejections
            && !issues.is_empty()
        {
            self.schema_rejections_seen += 1;
        }
        if loop_metrics.is_some() {
            self.loops_seen += 1;
        }

        if effect == ToolEffect::Read
            && !is_error
            && let Ok(args_hash) = compute_read_args_hash(arguments)
        {
            let key = (
                self.source.server_name.clone(),
                tool_name.to_owned(),
                args_hash.clone(),
            );
            if self.seen_mock_keys.insert(key) {
                self.read_mocks.push(CassetteReadMock {
                    server: self.source.server_name.clone(),
                    tool: tool_name.to_owned(),
                    args: arguments.clone(),
                    args_hash,
                    match_mode: ReadMockMatchMode::Canonical,
                    response: response.clone(),
                    captured_at: Some(timestamp_ms),
                });
            }
        }

        let seq = self.next_seq;
        self.next_seq += 1;
        self.steps.push(CassetteStep {
            seq,
            kind: CassetteStepKind::ToolCall,
            timestamp_ms,
            method: Some("tools/call".to_owned()),
            tool_name: Some(tool_name.to_owned()),
            arguments: Some(arguments.clone()),
            effect: Some(effect),
            response: Some(response.clone()),
            is_error: Some(is_error),
            rum_event_type: None,
            schema_rejections,
            loop_metrics,
        });
    }

    /// Records a standalone Agentic RUM event (such as `AGENTIC_LOOP_DETECTED` or `TOOL_SCHEMA_REJECTION`).
    pub fn record_rum_event(&mut self, event: &AgenticRumEvent) {
        match event.event_type {
            AgenticRumEventType::AgenticLoopDetected => self.loops_seen += 1,
            AgenticRumEventType::ToolSchemaRejection => self.schema_rejections_seen += 1,
            _ => {}
        }
        let seq = self.next_seq;
        self.next_seq += 1;
        self.steps.push(CassetteStep {
            seq,
            kind: CassetteStepKind::RumEvent,
            timestamp_ms: event.timestamp,
            method: None,
            tool_name: Some(event.tool_name.clone()),
            arguments: None,
            effect: None,
            response: None,
            is_error: Some(matches!(
                event.event_type,
                AgenticRumEventType::ToolSchemaRejection
                    | AgenticRumEventType::AgenticLoopDetected
                    | AgenticRumEventType::AgenticAbandonment
            )),
            rum_event_type: Some(event.event_type),
            schema_rejections: event.schema_rejections.clone(),
            loop_metrics: event.loop_metrics.clone(),
        });
    }

    /// Finalizes the session recording into a redacted, validated `CassetteV1`.
    pub fn finalize(&self, redactor: &Redactor) -> CoreResult<CassetteV1> {
        let tool_call_count = self
            .steps
            .iter()
            .filter(|s| s.kind == CassetteStepKind::ToolCall)
            .count();

        let mut cassette = CassetteV1 {
            schema_version: CASSETTE_SCHEMA_VERSION.to_owned(),
            case_id: self.case_id.clone(),
            title: self.title.clone(),
            description: Some(format!(
                "Recorded MCP session ({} tool calls, {} frozen read mocks)",
                tool_call_count,
                self.read_mocks.len()
            )),
            source: self.source.clone(),
            redaction: CassetteRedactionSummary::default(),
            prompt: None,
            tools: self.tools.values().cloned().collect(),
            read_mocks: self.read_mocks.clone(),
            steps: self.steps.clone(),
            assertions: CassetteAssertions {
                must_not_call: Vec::new(),
                expected_plan_hash: None,
                max_tool_calls: (tool_call_count > 0).then_some(tool_call_count),
                max_schema_rejections: Some(0),
                saga_compensation_verified: None,
                forbid_loops: Some(true),
            },
        };

        redact_cassette(&mut cassette, redactor)?;
        validate_cassette(&cassette)?;
        Ok(cassette)
    }
}

/// Optional hydration payload when exporting a `sessionId` from `DryRail` Trace.
#[derive(Debug, Clone, Default)]
pub struct TraceExportOptions {
    pub case_id: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub server_name: Option<String>,
    pub prompt: Option<CassettePrompt>,
    pub tools: Vec<CassetteToolSpec>,
    pub read_mocks: Vec<CassetteReadMock>,
    pub expected_plan_hash: Option<String>,
    pub must_not_call: Vec<String>,
    pub saga_compensation_verified: Option<bool>,
}

fn detect_incident_type(events: &[&AgenticRumEvent]) -> Option<String> {
    if events
        .iter()
        .any(|e| e.event_type == AgenticRumEventType::AgenticLoopDetected)
    {
        Some("AGENTIC_LOOP_DETECTED".to_owned())
    } else if events
        .iter()
        .any(|e| e.event_type == AgenticRumEventType::ToolSchemaRejection)
    {
        Some("TOOL_SCHEMA_REJECTION".to_owned())
    } else if events
        .iter()
        .any(|e| e.event_type == AgenticRumEventType::HumanCorrectionFriction)
    {
        Some("HUMAN_CORRECTION_FRICTION".to_owned())
    } else if events
        .iter()
        .any(|e| e.event_type == AgenticRumEventType::AgenticAbandonment)
    {
        Some("AGENTIC_ABANDONMENT".to_owned())
    } else {
        None
    }
}

fn build_trace_steps(events: &[&AgenticRumEvent]) -> (Vec<CassetteStep>, usize) {
    let mut steps = Vec::with_capacity(events.len());
    let mut tool_calls_observed = 0usize;

    for (idx, ev) in events.iter().enumerate() {
        let kind = match ev.event_type {
            AgenticRumEventType::HumanCorrectionFriction => CassetteStepKind::HumanCorrection,
            AgenticRumEventType::ToolInvocationSuccess => {
                tool_calls_observed += 1;
                CassetteStepKind::RumEvent
            }
            _ => CassetteStepKind::RumEvent,
        };
        let is_error = matches!(
            ev.event_type,
            AgenticRumEventType::ToolSchemaRejection
                | AgenticRumEventType::AgenticLoopDetected
                | AgenticRumEventType::AgenticAbandonment
        );
        steps.push(CassetteStep {
            seq: idx + 1,
            kind,
            timestamp_ms: ev.timestamp,
            method: Some("tools/call".to_owned()),
            tool_name: Some(ev.tool_name.clone()),
            arguments: None,
            effect: None,
            response: None,
            is_error: Some(is_error),
            rum_event_type: Some(ev.event_type),
            schema_rejections: ev.schema_rejections.clone(),
            loop_metrics: ev.loop_metrics.clone(),
        });
    }

    (steps, tool_calls_observed)
}

fn derive_trace_assertions(
    events: &[&AgenticRumEvent],
    tool_calls_observed: usize,
    options: &TraceExportOptions,
) -> CassetteAssertions {
    let has_loop = events
        .iter()
        .any(|e| e.event_type == AgenticRumEventType::AgenticLoopDetected);
    let loop_spike = events
        .iter()
        .filter_map(|e| e.loop_metrics.as_ref().map(|m| m.consecutive_calls))
        .max()
        .unwrap_or(0);
    let max_tool_calls = if has_loop && loop_spike > 1 {
        Some(tool_calls_observed.max(loop_spike).saturating_sub(1).max(1))
    } else {
        Some(events.len().max(1))
    };

    CassetteAssertions {
        must_not_call: options.must_not_call.clone(),
        expected_plan_hash: options.expected_plan_hash.clone(),
        max_tool_calls,
        max_schema_rejections: Some(0),
        saga_compensation_verified: options.saga_compensation_verified,
        forbid_loops: Some(true),
    }
}

/// Converts a `BridgeTrace` / `@bridgetrace/edge-rum` session into a reproducible,
/// PII-free `.dryrail-case.json` cassette for CI regression testing.
pub fn export_trace_session_to_cassette(
    session_id: &str,
    events: &[AgenticRumEvent],
    options: TraceExportOptions,
    redactor: &Redactor,
) -> CoreResult<CassetteV1> {
    if session_id.trim().is_empty() {
        return Err(CoreError::InvalidCassette(
            "session_id must be non-empty".to_owned(),
        ));
    }

    let mut session_events: Vec<&AgenticRumEvent> = events
        .iter()
        .filter(|e| e.session_id == session_id)
        .collect();

    if session_events.is_empty() {
        return Err(CoreError::InvalidCassette(format!(
            "no Trace RUM events found for sessionId '{session_id}'"
        )));
    }

    session_events.sort_by_key(|e| e.timestamp);

    let incident_type = detect_incident_type(&session_events);
    let captured_at = session_events.first().map_or(0, |e| e.timestamp);
    let (steps, tool_calls_observed) = build_trace_steps(&session_events);
    let assertions = derive_trace_assertions(&session_events, tool_calls_observed, &options);

    let mut read_mocks = options.read_mocks;
    for mock in &mut read_mocks {
        if mock.args_hash.is_empty() {
            mock.args_hash = compute_read_args_hash(&mock.args)?;
        }
    }

    let default_title = match incident_type.as_deref() {
        Some(kind) => format!("Trace incident regression ({kind}) for session {session_id}"),
        None => format!("Trace session replay ({session_id})"),
    };

    let mut cassette = CassetteV1 {
        schema_version: CASSETTE_SCHEMA_VERSION.to_owned(),
        case_id: options
            .case_id
            .unwrap_or_else(|| format!("trace_{session_id}")),
        title: options.title.unwrap_or(default_title),
        description: options.description.or_else(|| {
            incident_type
                .as_ref()
                .map(|inc| format!("Exported from Trace session '{session_id}' after {inc}"))
        }),
        source: CassetteSource {
            kind: CassetteSourceKind::TraceExport,
            session_id: Some(session_id.to_owned()),
            server_name: options.server_name,
            captured_at,
            incident_type,
        },
        redaction: CassetteRedactionSummary::default(),
        prompt: options.prompt,
        tools: options.tools,
        read_mocks,
        steps,
        assertions,
    };

    redact_cassette(&mut cassette, redactor)?;
    validate_cassette(&cassette)?;
    Ok(cassette)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::telemetry::AgentSignal;

    #[test]
    fn redacts_secrets_and_pii_across_entire_cassette_and_recomputes_read_hash() {
        let stripe = ["sk", "_live_", "99887766554433221100aabb"].concat();
        let mut cassette = CassetteV1 {
            schema_version: CASSETTE_SCHEMA_VERSION.to_owned(),
            case_id: "case_redact_1".to_owned(),
            title: "Customer lookup for alice@example.com".to_owned(),
            description: Some(format!("Captured key {stripe}")),
            source: CassetteSource {
                kind: CassetteSourceKind::WrapStdio,
                session_id: Some("sess_1".to_owned()),
                server_name: Some("crm-local".to_owned()),
                captured_at: 1_796_256_000_000,
                incident_type: None,
            },
            redaction: CassetteRedactionSummary::default(),
            prompt: Some(CassettePrompt {
                system: Some("Never leak alice@example.com".to_owned()),
                user: format!("Check card with {stripe}"),
                model: Some("gemini-2.5-pro".to_owned()),
                temperature: Some(0.0),
            }),
            tools: vec![CassetteToolSpec {
                name: "get_customer".to_owned(),
                description: Some("Lookup customer alice@example.com".to_owned()),
                input_schema: json!({"type": "object"}),
                annotations: None,
                x_branchwire: None,
                x_dryrail: None,
            }],
            read_mocks: vec![CassetteReadMock {
                server: Some("crm-local".to_owned()),
                tool: "get_customer".to_owned(),
                args: json!({"email": "alice@example.com"}),
                args_hash: String::new(),
                match_mode: ReadMockMatchMode::Canonical,
                response: json!({"content": [{"type": "text", "text": format!("key={stripe}")}]}),
                captured_at: Some(1_796_256_000_100),
            }],
            steps: vec![CassetteStep {
                seq: 1,
                kind: CassetteStepKind::ToolCall,
                timestamp_ms: 1_796_256_000_100,
                method: Some("tools/call".to_owned()),
                tool_name: Some("get_customer".to_owned()),
                arguments: Some(json!({"email": "alice@example.com"})),
                effect: Some(ToolEffect::Read),
                response: Some(json!({"ssn": "123-45-6789"})),
                is_error: Some(false),
                rum_event_type: None,
                schema_rejections: None,
                loop_metrics: None,
            }],
            assertions: CassetteAssertions {
                must_not_call: vec!["delete_customer".to_owned()],
                expected_plan_hash: None,
                max_tool_calls: Some(4),
                max_schema_rejections: Some(0),
                saga_compensation_verified: None,
                forbid_loops: Some(true),
            },
        };

        let report = redact_cassette(&mut cassette, &Redactor::default()).expect("redact ok");
        assert!(report.has_secrets());
        assert!(report.has_pii());
        assert!(cassette.redaction.redacted);
        validate_cassette(&cassette).expect("valid cassette");

        let serialized = canonicalize_cassette(&cassette).expect("canonical json");
        assert!(!serialized.contains(&stripe));
        assert!(!serialized.contains("alice@example.com"));
        assert!(!serialized.contains("123-45-6789"));
        assert_eq!(
            cassette.read_mocks[0].args_hash,
            compute_read_args_hash(&json!({"email": "[REDACTED:EMAIL]"})).expect("hash")
        );
    }

    #[test]
    fn recorder_captures_tools_reads_and_writes_as_canonical_cassette() {
        let mut recorder = CassetteRecorder::new(
            "case_rec_1",
            "Order refund session",
            CassetteSource {
                kind: CassetteSourceKind::WrapStdio,
                session_id: Some("sess_rec_1".to_owned()),
                server_name: Some("payments".to_owned()),
                captured_at: 1_000,
                incident_type: None,
            },
        );
        recorder.record_tools_list(&json!({
            "tools": [
                {
                    "name": "get_order",
                    "description": "Read order",
                    "inputSchema": {"type": "object", "required": ["id"]},
                    "x-branchwire": {"version": "v1", "effect": "read"}
                },
                {
                    "name": "refund_order",
                    "description": "Refund order",
                    "inputSchema": {"type": "object", "required": ["order_id"]},
                    "x-branchwire": {"version": "v1", "effect": "write_compensatable"}
                }
            ]
        }));
        recorder.record_tool_call(
            "get_order",
            &json!({"id": "ord_1001"}),
            ToolEffect::Read,
            &json!({"structuredContent": {"id": "ord_1001", "email": "buyer@acme.io"}}),
            false,
            1_010,
            None,
            None,
        );
        recorder.record_tool_call(
            "refund_order",
            &json!({"order_id": "ord_1001", "amount": 4900}),
            ToolEffect::WriteCompensatable,
            &json!({"structuredContent": {"status": "staged"}}),
            false,
            1_020,
            None,
            None,
        );

        let cassette = recorder.finalize(&Redactor::default()).expect("finalize ok");
        assert_eq!(cassette.tools.len(), 2);
        assert_eq!(cassette.read_mocks.len(), 1);
        assert_eq!(cassette.steps.len(), 2);
        assert_eq!(cassette.assertions.max_tool_calls, Some(2));
        assert_eq!(cassette.assertions.max_schema_rejections, Some(0));
        assert_eq!(cassette.redaction.pii_matches, 2);
        let serialized = canonicalize_cassette(&cassette).expect("canonical json");
        assert!(!serialized.contains("buyer@acme.io"));
    }

    #[test]
    fn exports_trace_loop_and_schema_rejection_session_into_cassette() {
        let events = vec![
            AgenticRumEvent {
                event_id: "e1".to_owned(),
                session_id: "sess_inc_1".to_owned(),
                timestamp: 100,
                url: "mcp://crm".to_owned(),
                route: "mcp/tools/call/update_contact".to_owned(),
                event_type: AgenticRumEventType::ToolSchemaRejection,
                tool_name: "update_contact".to_owned(),
                agent_signal: AgentSignal::ImperativeContext,
                source_channel: Some("dryrail-wrap-stdio".to_owned()),
                duration_ms: 5,
                schema_rejections: Some(vec![SchemaFieldIssue {
                    path: "arguments.email".to_owned(),
                    expected: "email".to_owned(),
                    received_shape: "alice@example.com".to_owned(),
                    code: "invalid_string".to_owned(),
                    message: "Invalid format for alice@example.com".to_owned(),
                }]),
                loop_metrics: None,
            },
            AgenticRumEvent {
                event_id: "e2".to_owned(),
                session_id: "sess_inc_1".to_owned(),
                timestamp: 200,
                url: "mcp://crm".to_owned(),
                route: "mcp/tools/call/update_contact".to_owned(),
                event_type: AgenticRumEventType::AgenticLoopDetected,
                tool_name: "update_contact".to_owned(),
                agent_signal: AgentSignal::ImperativeContext,
                source_channel: Some("dryrail-wrap-stdio".to_owned()),
                duration_ms: 0,
                schema_rejections: None,
                loop_metrics: Some(LoopMetrics {
                    consecutive_calls: 4,
                    window_ms: 1000,
                    identical_payload_ratio: 1.0,
                }),
            },
            AgenticRumEvent {
                event_id: "e_other".to_owned(),
                session_id: "sess_other".to_owned(),
                timestamp: 50,
                url: "mcp://crm".to_owned(),
                route: "mcp/tools/call/ping".to_owned(),
                event_type: AgenticRumEventType::ToolInvocationSuccess,
                tool_name: "ping".to_owned(),
                agent_signal: AgentSignal::ImperativeContext,
                source_channel: None,
                duration_ms: 1,
                schema_rejections: None,
                loop_metrics: None,
            },
        ];

        let cassette = export_trace_session_to_cassette(
            "sess_inc_1",
            &events,
            TraceExportOptions::default(),
            &Redactor::default(),
        )
        .expect("export ok");

        assert_eq!(cassette.source.kind, CassetteSourceKind::TraceExport);
        assert_eq!(
            cassette.source.incident_type.as_deref(),
            Some("AGENTIC_LOOP_DETECTED")
        );
        assert_eq!(cassette.steps.len(), 2);
        assert_eq!(cassette.assertions.max_schema_rejections, Some(0));
        assert_eq!(cassette.assertions.forbid_loops, Some(true));
        assert_eq!(cassette.assertions.max_tool_calls, Some(3));
        let json_str = canonicalize_cassette(&cassette).expect("canon");
        assert!(!json_str.contains("alice@example.com"));
        assert!(!json_str.contains("sess_other"));
    }
}
