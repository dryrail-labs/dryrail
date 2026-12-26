//! Deterministic policy engine, sliding-window rate limiting, and loop detection
//! for MCP `tools/call` traffic.

use crate::CoreResult;
use crate::mcp::{JSONRPC_POLICY_BLOCKED_CODE, JSONRPC_RATE_LIMITED_CODE, sha256_canonical_hex};
use crate::redact::{RedactionConfig, RedactionReport, Redactor};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// Tool side-effect classification matching `@branchwire/manifest` v1 semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolEffect {
    Read,
    WriteCompensatable,
    WriteIrreversible,
    BranchNative,
}

impl ToolEffect {
    pub fn is_mutating(self) -> bool {
        matches!(
            self,
            Self::WriteCompensatable | Self::WriteIrreversible | Self::BranchNative
        )
    }
}

/// Sliding-window rate limit configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RateLimitConfig {
    pub enabled: bool,
    pub max_calls_per_window: usize,
    pub window_ms: u64,
}

impl Default for RateLimitConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_calls_per_window: 120,
            window_ms: 60_000,
        }
    }
}

/// Sliding-window identical-call loop detection configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct LoopDetectionConfig {
    pub enabled: bool,
    pub consecutive_threshold: usize,
    pub window_ms: u64,
    pub block_on_loop: bool,
}

impl Default for LoopDetectionConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            consecutive_threshold: 4,
            window_ms: 30_000,
            block_on_loop: false,
        }
    }
}

/// Complete policy configuration for `dryrail wrap`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
#[allow(clippy::struct_excessive_bools)]
pub struct PolicyConfig {
    pub block_on_secret: bool,
    pub redact_outbound_args: bool,
    pub redact_inbound_results: bool,
    pub route_mutations_to_gateway: bool,
    pub gateway_all_tools: bool,
    pub block_irreversible_local: bool,
    pub blocked_tools: BTreeSet<String>,
    pub allowed_tools: BTreeSet<String>,
    pub tool_effects: BTreeMap<String, ToolEffect>,
    pub redaction: RedactionConfig,
    pub rate_limit: RateLimitConfig,
    pub loop_detection: LoopDetectionConfig,
}

impl Default for PolicyConfig {
    fn default() -> Self {
        Self {
            block_on_secret: true,
            redact_outbound_args: false,
            redact_inbound_results: true,
            route_mutations_to_gateway: false,
            gateway_all_tools: false,
            block_irreversible_local: false,
            blocked_tools: BTreeSet::new(),
            allowed_tools: BTreeSet::new(),
            tool_effects: BTreeMap::new(),
            redaction: RedactionConfig::default(),
            rate_limit: RateLimitConfig::default(),
            loop_detection: LoopDetectionConfig::default(),
        }
    }
}

/// Loop detection telemetry emitted when consecutive identical tool calls cross threshold.
#[derive(Debug, Clone, PartialEq)]
pub struct LoopDetectionHit {
    pub tool_name: String,
    pub consecutive_calls: usize,
    pub window_ms: u64,
    pub identical_payload_ratio: f64,
}

/// Deterministic decision returned by `PolicyEngine::evaluate_outbound_tool_call`.
#[derive(Debug, Clone, PartialEq)]
pub enum ToolDecision {
    AllowLocal {
        sanitized_arguments: Value,
        redaction: RedactionReport,
        loop_hit: Option<LoopDetectionHit>,
    },
    RouteToGateway {
        sanitized_arguments: Value,
        effect: ToolEffect,
        redaction: RedactionReport,
        loop_hit: Option<LoopDetectionHit>,
    },
    Block {
        jsonrpc_code: i64,
        reason_code: &'static str,
        message: String,
        details: Value,
        redaction: RedactionReport,
        loop_hit: Option<LoopDetectionHit>,
    },
}

/// Stateful per-session policy evaluator (non-blocking, single-threaded fast path).
#[derive(Debug)]
pub struct PolicyEngine {
    config: PolicyConfig,
    redactor: Redactor,
    rate_windows: BTreeMap<String, VecDeque<u64>>,
    call_history: VecDeque<(String, String, u64)>,
}

impl PolicyEngine {
    pub fn new(config: PolicyConfig) -> Self {
        let redactor = Redactor::new(config.redaction.clone());
        Self {
            config,
            redactor,
            rate_windows: BTreeMap::new(),
            call_history: VecDeque::new(),
        }
    }

    pub fn config(&self) -> &PolicyConfig {
        &self.config
    }

    pub fn redactor(&self) -> &Redactor {
        &self.redactor
    }

    /// Evaluates an outbound `tools/call` before forwarding to the local child or Gateway.
    pub fn evaluate_outbound_tool_call(
        &mut self,
        tool_name: &str,
        arguments: &Value,
        now_ms: u64,
    ) -> ToolDecision {
        if let Some(blocked) = self.check_tool_access_and_rate(tool_name, now_ms) {
            return blocked;
        }

        let mut working_args = arguments.clone();
        let scan_report = self.redactor.redact_json_value(&mut working_args);
        let effective_args = if self.config.redact_outbound_args {
            working_args
        } else {
            arguments.clone()
        };

        if self.config.block_on_secret && scan_report.has_secrets() {
            return ToolDecision::Block {
                jsonrpc_code: JSONRPC_POLICY_BLOCKED_CODE,
                reason_code: "DRYRAIL_SECRET_DETECTED",
                message: format!(
                    "Blocked outbound tools/call '{tool_name}': secret material detected in arguments."
                ),
                details: json!({
                    "tool": tool_name,
                    "secretMatches": scan_report.secret_matches,
                    "rules": scan_report.counts_by_rule.keys().collect::<Vec<_>>(),
                }),
                redaction: scan_report,
                loop_hit: None,
            };
        }

        let loop_hit = self.record_and_check_loop(tool_name, &effective_args, now_ms);
        if let Some(ref hit) = loop_hit
            && self.config.loop_detection.block_on_loop
        {
            return ToolDecision::Block {
                jsonrpc_code: JSONRPC_POLICY_BLOCKED_CODE,
                reason_code: "DRYRAIL_AGENTIC_LOOP",
                message: format!(
                    "Blocked tool '{tool_name}': agentic loop detected ({} identical calls in {} ms).",
                    hit.consecutive_calls, hit.window_ms
                ),
                details: json!({
                    "tool": tool_name,
                    "consecutiveCalls": hit.consecutive_calls,
                    "windowMs": hit.window_ms,
                }),
                redaction: scan_report,
                loop_hit,
            };
        }

        let effect = self.classify_tool(tool_name);
        if self.config.route_mutations_to_gateway
            && (self.config.gateway_all_tools || effect.is_mutating())
        {
            return ToolDecision::RouteToGateway {
                sanitized_arguments: effective_args,
                effect,
                redaction: scan_report,
                loop_hit,
            };
        }

        if self.config.block_irreversible_local && effect == ToolEffect::WriteIrreversible {
            return ToolDecision::Block {
                jsonrpc_code: JSONRPC_POLICY_BLOCKED_CODE,
                reason_code: "DRYRAIL_IRREVERSIBLE_BLOCKED",
                message: format!(
                    "Blocked irreversible local tool '{tool_name}' because Gateway dry-run bridging is not enabled."
                ),
                details: json!({ "tool": tool_name, "effect": "write_irreversible" }),
                redaction: scan_report,
                loop_hit,
            };
        }

        ToolDecision::AllowLocal {
            sanitized_arguments: effective_args,
            redaction: scan_report,
            loop_hit,
        }
    }

    fn check_tool_access_and_rate(&mut self, tool_name: &str, now_ms: u64) -> Option<ToolDecision> {
        if self.config.blocked_tools.contains(tool_name) {
            return Some(ToolDecision::Block {
                jsonrpc_code: JSONRPC_POLICY_BLOCKED_CODE,
                reason_code: "DRYRAIL_TOOL_BLOCKED",
                message: format!("Tool '{tool_name}' is blocked by DryRail local policy."),
                details: json!({ "tool": tool_name }),
                redaction: RedactionReport::default(),
                loop_hit: None,
            });
        }

        if !self.config.allowed_tools.is_empty() && !self.config.allowed_tools.contains(tool_name) {
            return Some(ToolDecision::Block {
                jsonrpc_code: JSONRPC_POLICY_BLOCKED_CODE,
                reason_code: "DRYRAIL_TOOL_NOT_ALLOWLISTED",
                message: format!("Tool '{tool_name}' is not in the DryRail allowed_tools list."),
                details: json!({ "tool": tool_name }),
                redaction: RedactionReport::default(),
                loop_hit: None,
            });
        }

        if !self.consume_rate_limit(tool_name, now_ms) {
            return Some(ToolDecision::Block {
                jsonrpc_code: JSONRPC_RATE_LIMITED_CODE,
                reason_code: "DRYRAIL_RATE_LIMITED",
                message: format!(
                    "Rate limit exceeded for tool '{tool_name}' ({} calls / {} ms).",
                    self.config.rate_limit.max_calls_per_window, self.config.rate_limit.window_ms
                ),
                details: json!({
                    "tool": tool_name,
                    "maxCalls": self.config.rate_limit.max_calls_per_window,
                    "windowMs": self.config.rate_limit.window_ms,
                }),
                redaction: RedactionReport::default(),
                loop_hit: None,
            });
        }

        None
    }

    /// Applies inbound redaction to a tool response before it returns to the LLM client.
    pub fn sanitize_inbound_response(&self, payload: &mut Value) -> RedactionReport {
        if !self.config.redact_inbound_results {
            return RedactionReport::default();
        }
        self.redactor.redact_json_value(payload)
    }

    pub fn classify_tool(&self, tool_name: &str) -> ToolEffect {
        if let Some(&explicit) = self.config.tool_effects.get(tool_name) {
            return explicit;
        }
        infer_tool_effect(tool_name)
    }

    /// Registers an explicit tool effect (e.g. from an `x-branchwire` manifest or `tools/list`).
    pub fn register_tool_effect(&mut self, tool_name: impl Into<String>, effect: ToolEffect) {
        self.config.tool_effects.insert(tool_name.into(), effect);
    }

    /// Parses a `BranchWire` `x-branchwire` manifest (`BranchWireConfig`, `ServerManifestConfig`,
    /// or `tools/list` result object) and populates explicit `tool_effects`.
    pub fn ingest_branchwire_manifest_value(&mut self, value: &Value) -> CoreResult<usize> {
        let mut count = 0usize;

        // 1. BranchWireConfig shape: { servers: { <server>: { tools: { <name>: { effect } } } } }
        if let Some(servers) = value.get("servers").and_then(Value::as_object) {
            for (server_id, server_cfg) in servers {
                if let Some(tools) = server_cfg.get("tools").and_then(Value::as_object) {
                    for (tool_name, manifest) in tools {
                        if let Some(effect) = parse_manifest_effect(manifest) {
                            self.register_tool_effect(tool_name.clone(), effect);
                            self.register_tool_effect(format!("{server_id}__{tool_name}"), effect);
                            count += 1;
                        }
                    }
                }
            }
        }

        // 2. ServerManifestConfig shape: { tools: { <name>: { effect } } }
        if let Some(tools_obj) = value.get("tools").and_then(Value::as_object) {
            for (tool_name, manifest) in tools_obj {
                if let Some(effect) = parse_manifest_effect(manifest) {
                    self.register_tool_effect(tool_name.clone(), effect);
                    count += 1;
                }
            }
        }

        // 3. MCP tools/list array shape: { tools: [ { name, annotations, "x-dryrail" | "x-branchwire": { effect } } ] }
        if let Some(tools_arr) = value.get("tools").and_then(Value::as_array) {
            for tool in tools_arr {
                let Some(name) = tool.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if let Some(effect) = tool
                    .get("x-dryrail")
                    .or_else(|| tool.get("x-branchwire"))
                    .and_then(parse_manifest_effect)
                    .or_else(|| infer_effect_from_annotations(tool.get("annotations")))
                {
                    self.register_tool_effect(name.to_owned(), effect);
                    count += 1;
                }
            }
        }

        Ok(count)
    }

    /// Loads and ingests a JSON `x-branchwire` manifest document.
    pub fn ingest_branchwire_manifest_json(&mut self, raw_json: &str) -> CoreResult<usize> {
        let value: Value = serde_json::from_str(raw_json)?;
        self.ingest_branchwire_manifest_value(&value)
    }

    fn consume_rate_limit(&mut self, tool_name: &str, now_ms: u64) -> bool {
        if !self.config.rate_limit.enabled {
            return true;
        }
        let window_ms = self.config.rate_limit.window_ms;
        let max_calls = self.config.rate_limit.max_calls_per_window;
        if max_calls == 0 {
            return false;
        }

        let queue = self.rate_windows.entry(tool_name.to_owned()).or_default();
        let cutoff = now_ms.saturating_sub(window_ms);
        while let Some(&oldest) = queue.front() {
            if oldest <= cutoff {
                queue.pop_front();
            } else {
                break;
            }
        }
        if queue.len() >= max_calls {
            return false;
        }
        queue.push_back(now_ms);
        true
    }

    fn record_and_check_loop(
        &mut self,
        tool_name: &str,
        arguments: &Value,
        now_ms: u64,
    ) -> Option<LoopDetectionHit> {
        if !self.config.loop_detection.enabled {
            return None;
        }
        let window_ms = self.config.loop_detection.window_ms;
        let threshold = self.config.loop_detection.consecutive_threshold.max(2);

        let args_hash = sha256_canonical_hex(arguments).unwrap_or_else(|_| "unhashed".to_owned());
        let cutoff = now_ms.saturating_sub(window_ms);
        while let Some((_, _, ts)) = self.call_history.front() {
            if *ts < cutoff {
                self.call_history.pop_front();
            } else {
                break;
            }
        }
        self.call_history
            .push_back((tool_name.to_owned(), args_hash.clone(), now_ms));

        let mut consecutive = 0usize;
        for (hist_tool, hist_hash, _) in self.call_history.iter().rev() {
            if hist_tool == tool_name && hist_hash == &args_hash {
                consecutive += 1;
            } else {
                break;
            }
        }

        if consecutive >= threshold {
            let total_in_window = self.call_history.len().max(1);
            #[allow(clippy::cast_precision_loss)]
            let ratio = (consecutive as f64 / total_in_window as f64).clamp(0.0, 1.0);
            Some(LoopDetectionHit {
                tool_name: tool_name.to_owned(),
                consecutive_calls: consecutive,
                window_ms,
                identical_payload_ratio: ratio,
            })
        } else {
            None
        }
    }
}

fn parse_manifest_effect(manifest: &Value) -> Option<ToolEffect> {
    let effect_val = manifest.get("effect")?;
    serde_json::from_value::<ToolEffect>(effect_val.clone()).ok()
}

fn infer_effect_from_annotations(annotations: Option<&Value>) -> Option<ToolEffect> {
    let obj = annotations?.as_object()?;
    if obj.get("destructiveHint").and_then(Value::as_bool) == Some(true) {
        return Some(ToolEffect::WriteIrreversible);
    }
    if obj.get("readOnlyHint").and_then(Value::as_bool) == Some(true) {
        return Some(ToolEffect::Read);
    }
    None
}

fn normalize_tool_name_snake(tool_name: &str) -> String {
    let base = tool_name.rsplit("__").next().unwrap_or(tool_name);
    let mut out = String::with_capacity(base.len() + 8);
    let mut prev_lower_or_digit = false;
    for ch in base.chars() {
        if ch == '-' || ch == '.' || ch == '/' || ch == ' ' {
            if !out.ends_with('_') && !out.is_empty() {
                out.push('_');
            }
            prev_lower_or_digit = false;
            continue;
        }
        if ch.is_ascii_uppercase() {
            if prev_lower_or_digit && !out.ends_with('_') {
                out.push('_');
            }
            out.push(ch.to_ascii_lowercase());
            prev_lower_or_digit = false;
        } else {
            out.push(ch.to_ascii_lowercase());
            prev_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        }
    }
    out
}

/// Conservative fail-closed naming heuristic when an explicit `x-dryrail` manifest is absent.
pub fn infer_tool_effect(tool_name: &str) -> ToolEffect {
    let normalized = normalize_tool_name_snake(tool_name);

    let irreversible_prefixes = [
        "delete_",
        "remove_",
        "drop_",
        "destroy_",
        "purge_",
        "truncate_",
        "send_",
        "charge_",
        "refund_",
        "transfer_",
        "payout_",
        "execute_",
        "run_",
        "commit_",
        "publish_",
        "post_",
        "emit_",
        "cancel_",
        "void_",
        "revoke_",
        "grant_",
        "capture_",
        "confirm_",
        "finalize_",
        "submit_",
        "trigger_",
        "merge_",
    ];
    for prefix in irreversible_prefixes {
        if normalized.starts_with(prefix) {
            return ToolEffect::WriteIrreversible;
        }
    }

    let compensatable_prefixes = [
        "create_",
        "update_",
        "upsert_",
        "set_",
        "put_",
        "patch_",
        "insert_",
        "write_",
        "add_",
        "assign_",
        "reserve_",
        "open_",
        "register_",
        "save_",
    ];
    for prefix in compensatable_prefixes {
        if normalized.starts_with(prefix) {
            return ToolEffect::WriteCompensatable;
        }
    }

    let read_prefixes = [
        "get_",
        "list_",
        "search_",
        "fetch_",
        "describe_",
        "find_",
        "read_",
        "lookup_",
        "query_",
        "retrieve_",
        "check_",
        "verify_",
        "count_",
        "show_",
        "analyze_",
        "inspect_",
    ];
    for prefix in read_prefixes {
        if normalized.starts_with(prefix) {
            return ToolEffect::Read;
        }
    }
    if matches!(normalized.as_str(), "ping" | "health" | "search") {
        return ToolEffect::Read;
    }

    ToolEffect::WriteIrreversible
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn blocks_outbound_secret_when_block_on_secret_enabled() {
        let mut engine = PolicyEngine::new(PolicyConfig::default());
        let secret = ["sk", "_test_", "abcdef0123456789abcdef"].concat();
        let decision = engine.evaluate_outbound_tool_call(
            "create_customer",
            &json!({ "apiKey": secret }),
            1_000,
        );
        match decision {
            ToolDecision::Block {
                reason_code,
                redaction,
                ..
            } => {
                assert_eq!(reason_code, "DRYRAIL_SECRET_DETECTED");
                assert!(redaction.has_secrets());
            }
            other => panic!("expected Block, got {other:?}"),
        }
    }

    #[test]
    fn enforces_rate_limit_and_window_expiry() {
        let config = PolicyConfig {
            rate_limit: RateLimitConfig {
                enabled: true,
                max_calls_per_window: 2,
                window_ms: 1_000,
            },
            ..PolicyConfig::default()
        };
        let mut engine = PolicyEngine::new(config);

        assert!(matches!(
            engine.evaluate_outbound_tool_call("get_user", &json!({"id": 1}), 100),
            ToolDecision::AllowLocal { .. }
        ));
        assert!(matches!(
            engine.evaluate_outbound_tool_call("get_user", &json!({"id": 2}), 200),
            ToolDecision::AllowLocal { .. }
        ));
        assert!(matches!(
            engine.evaluate_outbound_tool_call("get_user", &json!({"id": 3}), 300),
            ToolDecision::Block {
                reason_code: "DRYRAIL_RATE_LIMITED",
                ..
            }
        ));
        assert!(matches!(
            engine.evaluate_outbound_tool_call("get_user", &json!({"id": 4}), 1_200),
            ToolDecision::AllowLocal { .. }
        ));
    }

    #[test]
    fn detects_consecutive_identical_loops() {
        let config = PolicyConfig {
            loop_detection: LoopDetectionConfig {
                enabled: true,
                consecutive_threshold: 3,
                window_ms: 10_000,
                block_on_loop: false,
            },
            ..PolicyConfig::default()
        };
        let mut engine = PolicyEngine::new(config);
        let args = json!({ "query": "select * from orders" });

        assert!(matches!(
            engine.evaluate_outbound_tool_call("query_db", &args, 100),
            ToolDecision::AllowLocal { loop_hit: None, .. }
        ));
        assert!(matches!(
            engine.evaluate_outbound_tool_call("query_db", &args, 200),
            ToolDecision::AllowLocal { loop_hit: None, .. }
        ));
        match engine.evaluate_outbound_tool_call("query_db", &args, 300) {
            ToolDecision::AllowLocal {
                loop_hit: Some(hit),
                ..
            } => {
                assert_eq!(hit.consecutive_calls, 3);
                assert_eq!(hit.tool_name, "query_db");
            }
            other => panic!("expected loop hit, got {other:?}"),
        }
    }

    #[test]
    fn routes_mutating_calls_to_gateway_when_enabled() {
        let config = PolicyConfig {
            route_mutations_to_gateway: true,
            ..PolicyConfig::default()
        };
        let mut engine = PolicyEngine::new(config);

        assert!(matches!(
            engine.evaluate_outbound_tool_call("list_orders", &json!({}), 100),
            ToolDecision::AllowLocal { .. }
        ));
        assert!(matches!(
            engine.evaluate_outbound_tool_call(
                "stripe__refund_charge",
                &json!({"id": "ch_1"}),
                200
            ),
            ToolDecision::RouteToGateway {
                effect: ToolEffect::WriteIrreversible,
                ..
            }
        ));
    }

    #[test]
    fn ingests_branchwire_manifest_and_tools_list_annotations() {
        let mut engine = PolicyEngine::new(PolicyConfig {
            route_mutations_to_gateway: true,
            ..PolicyConfig::default()
        });

        let manifest_json = json!({
            "version": "v1",
            "servers": {
                "billing": {
                    "tools": {
                        "custom_op": { "effect": "write_compensatable" }
                    }
                }
            }
        })
        .to_string();

        let loaded = engine
            .ingest_branchwire_manifest_json(&manifest_json)
            .expect("ingest config manifest");
        assert_eq!(loaded, 1);
        assert_eq!(
            engine.classify_tool("custom_op"),
            ToolEffect::WriteCompensatable
        );
        assert_eq!(
            engine.classify_tool("billing__custom_op"),
            ToolEffect::WriteCompensatable
        );

        let tools_list = json!({
            "tools": [
                {
                    "name": "safe_lookup",
                    "annotations": { "readOnlyHint": true }
                },
                {
                    "name": "nuke_workspace",
                    "x-branchwire": { "version": "v1", "effect": "write_irreversible" }
                }
            ]
        });
        let list_count = engine
            .ingest_branchwire_manifest_value(&tools_list)
            .expect("ingest tools/list");
        assert_eq!(list_count, 2);
        assert_eq!(engine.classify_tool("safe_lookup"), ToolEffect::Read);
        assert_eq!(
            engine.classify_tool("nuke_workspace"),
            ToolEffect::WriteIrreversible
        );
    }
}
