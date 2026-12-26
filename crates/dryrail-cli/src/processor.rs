//! Shared MCP message processor enforcing policy, redaction, loop detection,
//! Gateway bridging, and non-blocking Agentic RUM telemetry across stdio and HTTP.

use crate::gateway_bridge::GatewayBridge;
use crate::telemetry_sink::{AuditRecord, TelemetrySender};
use dryrail_core::CoreResult;
use dryrail_core::cassette::{CassetteRecorder, CassetteV1};
use dryrail_core::mcp::{
    JsonRpcRequest, JsonRpcResponse, extract_tool_call_params, json_rpc_error,
    parse_json_rpc_request_value,
};
use dryrail_core::policy::{LoopDetectionHit, PolicyEngine, ToolDecision, ToolEffect};
use dryrail_core::redact::RedactionReport;
use dryrail_core::telemetry::{
    AgentSignal, AgenticRumEvent, AgenticRumEventType, LoopMetrics, SchemaFieldIssue, shape_summary,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Outcome of inspecting an outbound client -> server JSON-RPC message.
pub enum OutboundAction {
    /// Forward the (possibly argument-sanitized) JSON-RPC request to the child/upstream.
    Forward(JsonRpcRequest),
    /// Respond immediately to the client without invoking the child/upstream.
    RespondNow(JsonRpcResponse),
}

struct PendingCall {
    tool_name: String,
    arguments: Value,
    effect: ToolEffect,
    loop_metrics: Option<LoopMetrics>,
    started_at: Instant,
    outbound_redaction: RedactionReport,
    arguments_shape: String,
}

/// Thread-safe shared processor used by both `stdio` and `axum` HTTP proxies.
pub struct McpMessageProcessor {
    session_id: String,
    server_name: String,
    source_channel: String,
    policy: Arc<Mutex<PolicyEngine>>,
    gateway: Option<Arc<GatewayBridge>>,
    telemetry: TelemetrySender,
    pending_calls: Arc<Mutex<HashMap<String, PendingCall>>>,
    recorder: Option<Arc<Mutex<CassetteRecorder>>>,
}

impl McpMessageProcessor {
    pub fn new(
        server_name: String,
        source_channel: String,
        policy: PolicyEngine,
        gateway: Option<GatewayBridge>,
        telemetry: TelemetrySender,
    ) -> Self {
        Self {
            session_id: format!("sess_{}", Uuid::now_v7()),
            server_name,
            source_channel,
            policy: Arc::new(Mutex::new(policy)),
            gateway: gateway.map(Arc::new),
            telemetry,
            pending_calls: Arc::new(Mutex::new(HashMap::new())),
            recorder: None,
        }
    }

    /// Attaches a `CassetteRecorder` (`--record`) to capture this session as a PII-free `.dryrail-case.json`.
    #[must_use]
    pub fn with_recorder(mut self, recorder: CassetteRecorder) -> Self {
        self.recorder = Some(Arc::new(Mutex::new(recorder)));
        self
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Finalizes and redacts the recorded session cassette if `--record` was enabled.
    pub fn flush_recorded_cassette(&self) -> CoreResult<Option<CassetteV1>> {
        let Some(ref rec) = self.recorder else {
            return Ok(None);
        };
        let redactor = {
            let guard = self
                .policy
                .lock()
                .expect("policy mutex must not be poisoned");
            guard.redactor().clone()
        };
        let guard = rec.lock().expect("recorder mutex must not be poisoned");
        guard.finalize(&redactor).map(Some)
    }

    /// Processes an outbound JSON-RPC line/payload from the MCP client (agent/IDE).
    pub async fn handle_outbound(&self, raw_value: Value) -> OutboundAction {
        let req = match parse_json_rpc_request_value(raw_value) {
            Ok(parsed) => parsed,
            Err(err) => {
                return OutboundAction::RespondNow(json_rpc_error(
                    None,
                    -32600,
                    format!("Invalid JSON-RPC request: {err}"),
                    None,
                ));
            }
        };

        let Ok(Some(tool_call)) = extract_tool_call_params(&req) else {
            return OutboundAction::Forward(req);
        };

        self.handle_outbound_tool_call(req, &tool_call.name, &tool_call.arguments)
            .await
    }

    async fn handle_outbound_tool_call(
        &self,
        mut req: JsonRpcRequest,
        tool_name: &str,
        arguments: &Value,
    ) -> OutboundAction {
        let now_ms = current_unix_ms();
        let (decision, classified_effect) = {
            let mut guard = self
                .policy
                .lock()
                .expect("policy mutex must not be poisoned");
            let eff = guard.classify_tool(tool_name);
            let dec = guard.evaluate_outbound_tool_call(tool_name, arguments, now_ms);
            (dec, eff)
        };

        match decision {
            ToolDecision::Block {
                jsonrpc_code,
                reason_code,
                message,
                details,
                redaction,
                loop_hit,
            } => self.handle_blocked_tool_call(
                req.id,
                tool_name,
                arguments,
                classified_effect,
                jsonrpc_code,
                reason_code,
                message,
                &details,
                &redaction,
                loop_hit.as_ref(),
                now_ms,
            ),
            ToolDecision::RouteToGateway {
                sanitized_arguments,
                effect,
                redaction,
                loop_hit,
            } => {
                let loop_metrics = loop_hit.as_ref().map(to_loop_metrics);
                self.emit_loop_if_present(loop_hit.as_ref(), now_ms);
                replace_tool_arguments(&mut req, sanitized_arguments.clone());

                if let Some(ref bridge) = self.gateway {
                    return self
                        .forward_to_gateway_bridge(
                            bridge,
                            &req,
                            tool_name,
                            &sanitized_arguments,
                            effect,
                            redaction,
                            loop_metrics,
                            now_ms,
                        )
                        .await;
                }

                self.track_pending(
                    &req,
                    tool_name,
                    sanitized_arguments,
                    effect,
                    loop_metrics,
                    redaction,
                    shape_summary(arguments),
                );
                OutboundAction::Forward(req)
            }
            ToolDecision::AllowLocal {
                sanitized_arguments,
                redaction,
                loop_hit,
            } => {
                let loop_metrics = loop_hit.as_ref().map(to_loop_metrics);
                self.emit_loop_if_present(loop_hit.as_ref(), now_ms);
                replace_tool_arguments(&mut req, sanitized_arguments.clone());
                self.track_pending(
                    &req,
                    tool_name,
                    sanitized_arguments,
                    classified_effect,
                    loop_metrics,
                    redaction,
                    shape_summary(arguments),
                );
                OutboundAction::Forward(req)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_blocked_tool_call(
        &self,
        req_id: Option<Value>,
        tool_name: &str,
        arguments: &Value,
        classified_effect: ToolEffect,
        jsonrpc_code: i64,
        reason_code: &str,
        message: String,
        details: &Value,
        redaction: &RedactionReport,
        loop_hit: Option<&LoopDetectionHit>,
        now_ms: u64,
    ) -> OutboundAction {
        let loop_metrics = loop_hit.map(to_loop_metrics);
        self.emit_loop_if_present(loop_hit, now_ms);
        self.emit_blocked_telemetry(tool_name, reason_code, &message, arguments, redaction, now_ms);
        let resp = json_rpc_error(
            req_id,
            jsonrpc_code,
            message.clone(),
            Some(json!({ "code": reason_code, "details": details })),
        );
        self.record_step(
            tool_name,
            arguments,
            classified_effect,
            &serde_json::to_value(&resp).unwrap_or(Value::Null),
            true,
            now_ms,
            Some(vec![SchemaFieldIssue {
                path: "arguments".to_owned(),
                expected: "policy_compliant_payload".to_owned(),
                received_shape: shape_summary(arguments),
                code: reason_code.to_owned(),
                message,
            }]),
            loop_metrics,
        );
        OutboundAction::RespondNow(resp)
    }

    #[allow(clippy::too_many_arguments)]
    async fn forward_to_gateway_bridge(
        &self,
        bridge: &GatewayBridge,
        req: &JsonRpcRequest,
        tool_name: &str,
        sanitized_arguments: &Value,
        effect: ToolEffect,
        redaction: RedactionReport,
        loop_metrics: Option<LoopMetrics>,
        now_ms: u64,
    ) -> OutboundAction {
        let started = Instant::now();
        let mut resp = bridge.forward_shadow_tool_call(req).await;
        let inbound_report = self.sanitize_response_in_place(&mut resp);
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

        let mut combined = redaction;
        combined.merge(&inbound_report);
        self.emit_completion_telemetry(
            tool_name,
            &resp,
            duration_ms,
            &combined,
            Some(format!("gateway:{effect:?}")),
        );
        let resp_payload = response_payload_value(&resp);
        self.record_step(
            tool_name,
            sanitized_arguments,
            effect,
            &resp_payload,
            response_is_error(&resp),
            now_ms,
            None,
            loop_metrics,
        );
        OutboundAction::RespondNow(resp)
    }

    /// Processes an inbound JSON-RPC response from the child/upstream before sending to client.
    pub fn handle_inbound_response(&self, mut resp: JsonRpcResponse) -> JsonRpcResponse {
        let inbound_report = self.sanitize_response_in_place(&mut resp);
        self.learn_tools_from_response(&resp);

        if let Some(id_key) = resp.id.as_ref().and_then(json_id_key) {
            let pending = {
                let mut guard = self
                    .pending_calls
                    .lock()
                    .expect("pending mutex must not be poisoned");
                guard.remove(&id_key)
            };

            if let Some(call) = pending {
                let duration_ms =
                    u64::try_from(call.started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
                let mut combined = call.outbound_redaction;
                combined.merge(&inbound_report);
                self.emit_completion_telemetry(
                    &call.tool_name,
                    &resp,
                    duration_ms,
                    &combined,
                    None,
                );
                let is_schema_err = is_schema_error_response(&resp);
                if is_schema_err {
                    self.emit_schema_rejection(&call.tool_name, &call.arguments_shape, duration_ms);
                }
                let issues = if is_schema_err {
                    Some(vec![SchemaFieldIssue {
                        path: "arguments".to_owned(),
                        expected: "valid_tool_schema".to_owned(),
                        received_shape: call.arguments_shape.clone(),
                        code: "MCP_TOOL_ERROR".to_owned(),
                        message: "Tool rejected arguments or returned execution error.".to_owned(),
                    }])
                } else {
                    None
                };
                let resp_payload = response_payload_value(&resp);
                self.record_step(
                    &call.tool_name,
                    &call.arguments,
                    call.effect,
                    &resp_payload,
                    response_is_error(&resp),
                    current_unix_ms(),
                    issues,
                    call.loop_metrics,
                );
            }
        }

        resp
    }

    /// Redacts secrets/PII inside server-emitted notifications or arbitrary JSON payloads.
    pub fn sanitize_notification_value(&self, value: &mut Value) -> RedactionReport {
        let guard = self
            .policy
            .lock()
            .expect("policy mutex must not be poisoned");
        guard.sanitize_inbound_response(value)
    }

    #[allow(clippy::too_many_arguments)]
    fn record_step(
        &self,
        tool_name: &str,
        arguments: &Value,
        effect: ToolEffect,
        response: &Value,
        is_error: bool,
        timestamp_ms: u64,
        schema_rejections: Option<Vec<SchemaFieldIssue>>,
        loop_metrics: Option<LoopMetrics>,
    ) {
        let Some(ref rec) = self.recorder else {
            return;
        };
        let mut guard = rec.lock().expect("recorder mutex must not be poisoned");
        guard.record_tool_call(
            tool_name,
            arguments,
            effect,
            response,
            is_error,
            timestamp_ms,
            schema_rejections,
            loop_metrics,
        );
    }

    fn learn_tools_from_response(&self, resp: &JsonRpcResponse) {
        let Some(ref result) = resp.result else {
            return;
        };
        if result.get("tools").and_then(Value::as_array).is_none() {
            return;
        }
        {
            let mut guard = self
                .policy
                .lock()
                .expect("policy mutex must not be poisoned");
            let _ = guard.ingest_branchwire_manifest_value(result);
        }
        if let Some(ref rec) = self.recorder {
            let mut guard = rec.lock().expect("recorder mutex must not be poisoned");
            guard.record_tools_list(result);
        }
    }

    fn sanitize_response_in_place(&self, resp: &mut JsonRpcResponse) -> RedactionReport {
        let guard = self
            .policy
            .lock()
            .expect("policy mutex must not be poisoned");
        let mut total = RedactionReport::default();
        if let Some(ref mut result) = resp.result {
            total.merge(&guard.sanitize_inbound_response(result));
        }
        if let Some(ref mut err) = resp.error {
            let (sanitized_msg, msg_report) = guard.redactor().redact_str(&err.message);
            if msg_report.total_matches > 0 {
                err.message = sanitized_msg;
                total.merge(&msg_report);
            }
            if let Some(ref mut data) = err.data {
                total.merge(&guard.sanitize_inbound_response(data));
            }
        }
        total
    }

    #[allow(clippy::too_many_arguments)]
    fn track_pending(
        &self,
        req: &JsonRpcRequest,
        tool_name: &str,
        arguments: Value,
        effect: ToolEffect,
        loop_metrics: Option<LoopMetrics>,
        outbound_redaction: RedactionReport,
        arguments_shape: String,
    ) {
        let Some(id_key) = req.id.as_ref().and_then(json_id_key) else {
            return;
        };
        let mut guard = self
            .pending_calls
            .lock()
            .expect("pending mutex must not be poisoned");
        guard.insert(
            id_key,
            PendingCall {
                tool_name: tool_name.to_owned(),
                arguments,
                effect,
                loop_metrics,
                started_at: Instant::now(),
                outbound_redaction,
                arguments_shape,
            },
        );
    }

    fn emit_loop_if_present(&self, loop_hit: Option<&LoopDetectionHit>, now_ms: u64) {
        let Some(hit) = loop_hit else {
            return;
        };
        self.telemetry.emit_rum(AgenticRumEvent {
            event_id: format!("evt_{}", Uuid::now_v7()),
            session_id: self.session_id.clone(),
            timestamp: now_ms,
            url: format!("mcp://{}", self.server_name),
            route: format!("mcp/tools/call/{}", hit.tool_name),
            event_type: AgenticRumEventType::AgenticLoopDetected,
            tool_name: hit.tool_name.clone(),
            agent_signal: AgentSignal::ImperativeContext,
            source_channel: Some(self.source_channel.clone()),
            duration_ms: 0,
            schema_rejections: None,
            loop_metrics: Some(LoopMetrics {
                consecutive_calls: hit.consecutive_calls,
                window_ms: hit.window_ms,
                identical_payload_ratio: hit.identical_payload_ratio,
            }),
        });
    }

    fn emit_blocked_telemetry(
        &self,
        tool_name: &str,
        reason_code: &str,
        message: &str,
        arguments: &Value,
        redaction: &RedactionReport,
        now_ms: u64,
    ) {
        self.telemetry.emit_rum(AgenticRumEvent {
            event_id: format!("evt_{}", Uuid::now_v7()),
            session_id: self.session_id.clone(),
            timestamp: now_ms,
            url: format!("mcp://{}", self.server_name),
            route: format!("mcp/tools/call/{tool_name}"),
            event_type: AgenticRumEventType::ToolSchemaRejection,
            tool_name: tool_name.to_owned(),
            agent_signal: AgentSignal::ImperativeContext,
            source_channel: Some(self.source_channel.clone()),
            duration_ms: 0,
            schema_rejections: Some(vec![SchemaFieldIssue {
                path: "arguments".to_owned(),
                expected: "policy_compliant_payload".to_owned(),
                received_shape: shape_summary(arguments),
                code: reason_code.to_owned(),
                message: message.to_owned(),
            }]),
            loop_metrics: None,
        });

        self.telemetry.emit_audit(AuditRecord {
            timestamp_ms: now_ms,
            server: self.server_name.clone(),
            tool_name: tool_name.to_owned(),
            action: "blocked".to_owned(),
            duration_ms: 0,
            secret_matches: redaction.secret_matches,
            pii_matches: redaction.pii_matches,
            reason_code: Some(reason_code.to_owned()),
        });
    }

    fn emit_completion_telemetry(
        &self,
        tool_name: &str,
        resp: &JsonRpcResponse,
        duration_ms: u64,
        redaction: &RedactionReport,
        action_override: Option<String>,
    ) {
        let now_ms = current_unix_ms();
        let is_err = resp.error.is_some()
            || resp
                .result
                .as_ref()
                .and_then(|r| r.get("isError"))
                .and_then(Value::as_bool)
                .unwrap_or(false);

        if !is_err {
            self.telemetry.emit_rum(AgenticRumEvent {
                event_id: format!("evt_{}", Uuid::now_v7()),
                session_id: self.session_id.clone(),
                timestamp: now_ms,
                url: format!("mcp://{}", self.server_name),
                route: format!("mcp/tools/call/{tool_name}"),
                event_type: AgenticRumEventType::ToolInvocationSuccess,
                tool_name: tool_name.to_owned(),
                agent_signal: AgentSignal::ImperativeContext,
                source_channel: Some(self.source_channel.clone()),
                duration_ms,
                schema_rejections: None,
                loop_metrics: None,
            });
        }

        let action = action_override.unwrap_or_else(|| {
            if is_err {
                "error".to_owned()
            } else {
                "allowed".to_owned()
            }
        });
        self.telemetry.emit_audit(AuditRecord {
            timestamp_ms: now_ms,
            server: self.server_name.clone(),
            tool_name: tool_name.to_owned(),
            action,
            duration_ms,
            secret_matches: redaction.secret_matches,
            pii_matches: redaction.pii_matches,
            reason_code: resp.error.as_ref().map(|e| format!("jsonrpc:{}", e.code)),
        });
    }

    fn emit_schema_rejection(&self, tool_name: &str, args_shape: &str, duration_ms: u64) {
        self.telemetry.emit_rum(AgenticRumEvent {
            event_id: format!("evt_{}", Uuid::now_v7()),
            session_id: self.session_id.clone(),
            timestamp: current_unix_ms(),
            url: format!("mcp://{}", self.server_name),
            route: format!("mcp/tools/call/{tool_name}"),
            event_type: AgenticRumEventType::ToolSchemaRejection,
            tool_name: tool_name.to_owned(),
            agent_signal: AgentSignal::ImperativeContext,
            source_channel: Some(self.source_channel.clone()),
            duration_ms,
            schema_rejections: Some(vec![SchemaFieldIssue {
                path: "arguments".to_owned(),
                expected: "valid_tool_schema".to_owned(),
                received_shape: args_shape.to_owned(),
                code: "MCP_TOOL_ERROR".to_owned(),
                message: "Tool rejected arguments or returned execution error.".to_owned(),
            }]),
            loop_metrics: None,
        });
    }
}

fn replace_tool_arguments(req: &mut JsonRpcRequest, new_args: Value) {
    if let Some(Value::Object(map)) = req.params.as_mut() {
        map.insert("arguments".to_owned(), new_args);
    } else {
        let mut map = Map::new();
        map.insert("arguments".to_owned(), new_args);
        req.params = Some(Value::Object(map));
    }
}

fn json_id_key(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        Value::Null | Value::Bool(_) | Value::Array(_) | Value::Object(_) => None,
    }
}

fn to_loop_metrics(hit: &LoopDetectionHit) -> LoopMetrics {
    LoopMetrics {
        consecutive_calls: hit.consecutive_calls,
        window_ms: hit.window_ms,
        identical_payload_ratio: hit.identical_payload_ratio,
    }
}

fn response_is_error(resp: &JsonRpcResponse) -> bool {
    resp.error.is_some()
        || resp
            .result
            .as_ref()
            .and_then(|r| r.get("isError"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
}

fn response_payload_value(resp: &JsonRpcResponse) -> Value {
    if let Some(ref result) = resp.result {
        return result.clone();
    }
    if let Some(ref err) = resp.error {
        return serde_json::to_value(err).unwrap_or(Value::Null);
    }
    Value::Null
}

fn is_schema_error_response(resp: &JsonRpcResponse) -> bool {
    if let Some(ref err) = resp.error {
        return err.code == -32602;
    }
    resp.result
        .as_ref()
        .and_then(|r| r.get("isError"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn current_unix_ms() -> u64 {
    u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(u64::MAX)
}
