//! Pure deterministic Cassette v1 replay evaluator and CI reporters
//! (Terminal, JSON, SARIF v2.1.0, and Pull Request Markdown).

use crate::CoreResult;
use crate::cassette::{
    CassetteReadMock, CassetteStepKind, CassetteV1, ReadMockMatchMode, compute_read_args_hash,
    validate_cassette,
};
use crate::mcp::canonicalize_json;
use crate::policy::{PolicyConfig, PolicyEngine, ToolEffect};
use crate::telemetry::AgenticRumEventType;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fmt::Write as _;

/// Single deterministic assertion evaluation result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayAssertionResult {
    pub rule_id: String,
    pub name: String,
    pub passed: bool,
    pub message: String,
}

/// Evaluation report for a single `.dryrail-case.json` cassette.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayCaseReport {
    pub case_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub passed: bool,
    pub plan_hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_plan_hash: Option<String>,
    pub plan_diff_markdown: String,
    pub total_tool_calls: usize,
    pub schema_rejections: usize,
    pub loops_detected: usize,
    pub read_mock_hits: usize,
    pub read_mock_misses: usize,
    pub compensation_verified: bool,
    pub assertions: Vec<ReplayAssertionResult>,
}

/// Aggregated CI regression suite report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaySuiteReport {
    pub passed: bool,
    pub total_cases: usize,
    pub passed_cases: usize,
    pub failed_cases: usize,
    pub cases: Vec<ReplayCaseReport>,
}

/// Optional Gateway seal results supplied when running against a live `BranchWire` Gateway.
#[derive(Debug, Clone, Default)]
pub struct ReplayEvaluationContext {
    pub file_path: Option<String>,
    pub plan_hash: Option<String>,
    pub plan_diff_markdown: Option<String>,
    pub reversibility_classification: Option<String>,
    pub fail_on_mock_miss: bool,
}

fn matches_json_subset(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Object(exp_map), Value::Object(act_map)) => exp_map.iter().all(|(k, v)| {
            act_map
                .get(k)
                .is_some_and(|act_v| matches_json_subset(v, act_v))
        }),
        (Value::Array(exp_arr), Value::Array(act_arr)) => {
            exp_arr.len() == act_arr.len()
                && exp_arr
                    .iter()
                    .zip(act_arr.iter())
                    .all(|(e, a)| matches_json_subset(e, a))
        }
        _ => expected == actual,
    }
}

/// Matches a read call against frozen `CassetteReadMock` entries deterministically.
pub fn lookup_read_mock<'a>(
    mocks: &'a [CassetteReadMock],
    tool: &str,
    args: &Value,
) -> Option<&'a CassetteReadMock> {
    let args_hash = compute_read_args_hash(args).ok()?;
    let canonical_args = canonicalize_json(args).ok();
    let exact_args = serde_json::to_string(args).ok();

    if let Some(found) = mocks.iter().find(|m| {
        m.tool == tool
            && m.match_mode == ReadMockMatchMode::Exact
            && exact_args
                .as_deref()
                .is_some_and(|e| serde_json::to_string(&m.args).ok().as_deref() == Some(e))
    }) {
        return Some(found);
    }

    if let Some(found) = mocks.iter().find(|m| {
        m.tool == tool
            && m.match_mode == ReadMockMatchMode::Canonical
            && (m.args_hash == args_hash
                || canonical_args
                    .as_deref()
                    .is_some_and(|c| canonicalize_json(&m.args).ok().as_deref() == Some(c)))
    }) {
        return Some(found);
    }

    if let Some(found) = mocks.iter().find(|m| {
        m.tool == tool
            && m.match_mode == ReadMockMatchMode::Subset
            && matches_json_subset(&m.args, args)
    }) {
        return Some(found);
    }

    mocks
        .iter()
        .find(|m| m.tool == tool && m.match_mode == ReadMockMatchMode::ToolOnly)
}

struct StepExecutionSummary {
    executed_tools: Vec<String>,
    schema_rejections: usize,
    loops_detected: usize,
    read_mock_hits: usize,
    read_mock_misses: usize,
}

fn execute_cassette_steps(
    cassette: &CassetteV1,
    policy: &mut PolicyEngine,
) -> StepExecutionSummary {
    let mut summary = StepExecutionSummary {
        executed_tools: Vec::new(),
        schema_rejections: 0,
        loops_detected: 0,
        read_mock_hits: 0,
        read_mock_misses: 0,
    };

    for step in &cassette.steps {
        if matches!(
            step.kind,
            CassetteStepKind::ToolCall | CassetteStepKind::McpRequest
        ) && let Some(ref tool_name) = step.tool_name
        {
            summary.executed_tools.push(tool_name.clone());
            let args = step.arguments.clone().unwrap_or_else(|| json!({}));
            let eff = step.effect.unwrap_or_else(|| policy.classify_tool(tool_name));
            if eff == ToolEffect::Read {
                if lookup_read_mock(&cassette.read_mocks, tool_name, &args).is_some() {
                    summary.read_mock_hits += 1;
                } else {
                    summary.read_mock_misses += 1;
                }
            }
            let decision = policy.evaluate_outbound_tool_call(tool_name, &args, step.timestamp_ms);
            match decision {
                crate::policy::ToolDecision::Block { loop_hit, .. } => {
                    if loop_hit.is_some() {
                        summary.loops_detected += 1;
                    }
                    summary.schema_rejections += 1;
                }
                crate::policy::ToolDecision::AllowLocal { loop_hit, .. }
                | crate::policy::ToolDecision::RouteToGateway { loop_hit, .. } => {
                    if loop_hit.is_some() {
                        summary.loops_detected += 1;
                    }
                }
            }
            if step
                .schema_rejections
                .as_ref()
                .is_some_and(|issues| !issues.is_empty())
            {
                summary.schema_rejections += 1;
            }
        } else if step.kind == CassetteStepKind::RumEvent {
            match step.rum_event_type {
                Some(AgenticRumEventType::ToolSchemaRejection) => summary.schema_rejections += 1,
                Some(AgenticRumEventType::AgenticLoopDetected) => summary.loops_detected += 1,
                _ => {}
            }
        }
    }

    summary
}

fn evaluate_limit_assertions(
    cassette: &CassetteV1,
    summary: &StepExecutionSummary,
    assertions: &mut Vec<ReplayAssertionResult>,
) {
    let rules = &cassette.assertions;

    if let Some(max_calls) = rules.max_tool_calls {
        let passed = summary.executed_tools.len() <= max_calls;
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL003".to_owned(),
            name: "max_tool_calls".to_owned(),
            passed,
            message: if passed {
                format!(
                    "Tool calls ({}) within max_tool_calls ({max_calls}).",
                    summary.executed_tools.len()
                )
            } else {
                format!(
                    "Tool call budget exceeded: {} > {max_calls}.",
                    summary.executed_tools.len()
                )
            },
        });
    }

    if let Some(max_rej) = rules.max_schema_rejections {
        let passed = summary.schema_rejections <= max_rej;
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL004".to_owned(),
            name: "max_schema_rejections".to_owned(),
            passed,
            message: if passed {
                format!(
                    "Schema rejections ({}) within limit ({max_rej}).",
                    summary.schema_rejections
                )
            } else {
                format!(
                    "Schema rejection regression: {} > {max_rej}.",
                    summary.schema_rejections
                )
            },
        });
    }

    if rules.forbid_loops == Some(true) {
        let passed = summary.loops_detected == 0;
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL005".to_owned(),
            name: "forbid_loops".to_owned(),
            passed,
            message: if passed {
                "No agentic loops detected.".to_owned()
            } else {
                format!(
                    "Agentic loop detected ({} loop event(s)).",
                    summary.loops_detected
                )
            },
        });
    }
}

fn evaluate_replay_assertions(
    cassette: &CassetteV1,
    summary: &StepExecutionSummary,
    plan_hash: &str,
    ctx: &ReplayEvaluationContext,
) -> (Vec<ReplayAssertionResult>, bool) {
    let mut assertions = Vec::new();
    let rules = &cassette.assertions;

    if !rules.must_not_call.is_empty() {
        let forbidden: BTreeSet<&str> = rules.must_not_call.iter().map(String::as_str).collect();
        let violated: BTreeSet<&str> = summary
            .executed_tools
            .iter()
            .map(String::as_str)
            .filter(|name| forbidden.contains(*name))
            .collect();
        let passed = violated.is_empty();
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL001".to_owned(),
            name: "must_not_call".to_owned(),
            passed,
            message: if passed {
                "No forbidden tools were invoked.".to_owned()
            } else {
                format!(
                    "Forbidden tool(s) invoked: {}.",
                    violated.into_iter().collect::<Vec<_>>().join(", ")
                )
            },
        });
    }

    if let Some(ref expected) = rules.expected_plan_hash {
        let passed = plan_hash == expected;
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL002".to_owned(),
            name: "expected_plan_hash".to_owned(),
            passed,
            message: if passed {
                format!("Plan hash matches expected ({plan_hash}).")
            } else {
                format!("Plan Diff regression: expected planHash {expected}, got {plan_hash}.")
            },
        });
    }

    evaluate_limit_assertions(cassette, summary, &mut assertions);

    let compensation_verified = if rules.saga_compensation_verified == Some(true) {
        let ok = verify_offline_compensation(cassette, ctx.reversibility_classification.as_deref());
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL006".to_owned(),
            name: "saga_compensation_verified".to_owned(),
            passed: ok,
            message: if ok {
                "Saga reverse compensation verified.".to_owned()
            } else {
                "Saga contains irreversible or uncompensated write steps.".to_owned()
            },
        });
        ok
    } else {
        true
    };

    if ctx.fail_on_mock_miss && summary.read_mock_misses > 0 {
        assertions.push(ReplayAssertionResult {
            rule_id: "DRYRAIL007".to_owned(),
            name: "read_mock_coverage".to_owned(),
            passed: false,
            message: format!(
                "Unmocked read tool calls detected ({} miss(es)).",
                summary.read_mock_misses
            ),
        });
    }

    (assertions, compensation_verified)
}

/// Evaluates a `CassetteV1` deterministically using `PolicyEngine` invariants and optional Gateway seal state.
pub fn evaluate_cassette(
    cassette: &CassetteV1,
    policy_config: PolicyConfig,
    ctx: ReplayEvaluationContext,
) -> CoreResult<ReplayCaseReport> {
    validate_cassette(cassette)?;

    let mut policy = PolicyEngine::new(policy_config);
    for tool in &cassette.tools {
        let obj = json!({
            "tools": [{
                "name": tool.name,
                "annotations": tool.annotations,
                "x-dryrail": tool.x_dryrail,
                "x-branchwire": tool.x_branchwire,
            }]
        });
        let _ = policy.ingest_branchwire_manifest_value(&obj);
    }

    let summary = execute_cassette_steps(cassette, &mut policy);
    let plan_hash = ctx.plan_hash.clone().unwrap_or_else(|| {
        crate::cassette::cassette_sha256(cassette).unwrap_or_else(|_| "unknown".to_owned())
    });

    let (assertions, compensation_verified) =
        evaluate_replay_assertions(cassette, &summary, &plan_hash, &ctx);
    let passed = assertions.iter().all(|a| a.passed);

    Ok(ReplayCaseReport {
        case_id: cassette.case_id.clone(),
        title: cassette.title.clone(),
        file_path: ctx.file_path,
        passed,
        plan_hash,
        expected_plan_hash: cassette.assertions.expected_plan_hash.clone(),
        plan_diff_markdown: ctx.plan_diff_markdown.unwrap_or_default(),
        total_tool_calls: summary.executed_tools.len(),
        schema_rejections: summary.schema_rejections,
        loops_detected: summary.loops_detected,
        read_mock_hits: summary.read_mock_hits,
        read_mock_misses: summary.read_mock_misses,
        compensation_verified,
        assertions,
    })
}

fn verify_offline_compensation(cassette: &CassetteV1, classification: Option<&str>) -> bool {
    if let Some(cls) = classification {
        return !matches!(cls, "partially_irreversible" | "fully_irreversible");
    }
    for step in &cassette.steps {
        if let Some(ToolEffect::WriteIrreversible) = step.effect {
            return false;
        }
        if let Some(ToolEffect::WriteCompensatable) = step.effect
            && let Some(ref tool_name) = step.tool_name
        {
            let has_comp = cassette.tools.iter().any(|t| {
                t.name == *tool_name
                    && t.x_dryrail
                        .as_ref()
                        .or(t.x_branchwire.as_ref())
                        .and_then(|m| m.get("compensateWith"))
                        .is_some()
            });
            if !has_comp {
                return false;
            }
        }
    }
    true
}

pub fn aggregate_suite(cases: Vec<ReplayCaseReport>) -> ReplaySuiteReport {
    let total_cases = cases.len();
    let passed_cases = cases.iter().filter(|c| c.passed).count();
    let failed_cases = total_cases.saturating_sub(passed_cases);
    ReplaySuiteReport {
        passed: failed_cases == 0,
        total_cases,
        passed_cases,
        failed_cases,
        cases,
    }
}

pub fn format_terminal_report(suite: &ReplaySuiteReport) -> String {
    let mut out = String::new();
    out.push_str("DryRail Replay Regression Report\n");
    out.push_str("================================\n");
    let status = if suite.passed { "PASS" } else { "FAIL" };
    let _ = writeln!(
        out,
        "Result: {status} ({}/{} passed, {} failed)\n",
        suite.passed_cases, suite.total_cases, suite.failed_cases
    );

    for item in &suite.cases {
        let badge = if item.passed { "[PASS]" } else { "[FAIL]" };
        let _ = writeln!(out, "{badge} {}: {}", item.case_id, item.title);
        let _ = writeln!(
            out,
            "  calls={} schemaRejections={} loops={} readHits={} readMisses={} planHash={}",
            item.total_tool_calls,
            item.schema_rejections,
            item.loops_detected,
            item.read_mock_hits,
            item.read_mock_misses,
            item.plan_hash
        );
        for a in &item.assertions {
            let mark = if a.passed { "ok" } else { "FAIL" };
            let _ = writeln!(out, "  - [{mark}] ({}) {}: {}", a.rule_id, a.name, a.message);
        }
        out.push('\n');
    }
    out
}

pub fn format_sarif_report(suite: &ReplaySuiteReport) -> CoreResult<String> {
    let mut results = Vec::new();
    for item in &suite.cases {
        let uri = item
            .file_path
            .clone()
            .unwrap_or_else(|| format!("{}.dryrail-case.json", item.case_id));
        for a in &item.assertions {
            if a.passed {
                continue;
            }
            let level = if a.rule_id == "DRYRAIL007" {
                "warning"
            } else {
                "error"
            };
            results.push(json!({
                "ruleId": a.rule_id,
                "level": level,
                "message": { "text": format!("[{}] {}: {}", item.case_id, a.name, a.message) },
                "locations": [{
                    "physicalLocation": {
                        "artifactLocation": { "uri": uri },
                        "region": { "startLine": 1, "startColumn": 1 }
                    }
                }],
                "properties": {
                    "caseId": item.case_id,
                    "planHash": item.plan_hash,
                    "expectedPlanHash": item.expected_plan_hash,
                }
            }));
        }
    }

    let sarif = json!({
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [{
            "tool": {
                "driver": {
                    "name": "DryRail Replay",
                    "version": "0.1.0",
                    "informationUri": "https://github.com/dryrail-labs/dryrail",
                    "rules": [
                        { "id": "DRYRAIL001", "name": "MustNotCallToolInvoked", "shortDescription": { "text": "Forbidden tool was invoked during replay." } },
                        { "id": "DRYRAIL002", "name": "PlanHashRegression", "shortDescription": { "text": "Transactional Plan Diff hash changed." } },
                        { "id": "DRYRAIL003", "name": "ToolCallBudgetExceeded", "shortDescription": { "text": "Tool call count exceeded max_tool_calls." } },
                        { "id": "DRYRAIL004", "name": "SchemaRejectionRegression", "shortDescription": { "text": "Zod/MCP schema validation rejection detected." } },
                        { "id": "DRYRAIL005", "name": "AgenticLoopDetected", "shortDescription": { "text": "Consecutive identical tool call loop detected." } },
                        { "id": "DRYRAIL006", "name": "SagaCompensationUnverified", "shortDescription": { "text": "Saga reverse compensation could not be verified." } },
                        { "id": "DRYRAIL007", "name": "ReadMockCoverageMiss", "shortDescription": { "text": "Unmocked read tool invocation detected." } }
                    ]
                }
            },
            "results": results
        }]
    });

    Ok(format!("{}\n", serde_json::to_string_pretty(&sarif)?))
}

pub fn format_pr_markdown(suite: &ReplaySuiteReport) -> String {
    let mut out = String::new();
    let status = if suite.passed { "PASSED" } else { "FAILED" };
    let _ = writeln!(out, "## DryRail Replay Regression Gate: {status}\n");
    let _ = writeln!(
        out,
        "- Cases: {}/{} passed, {} failed\n",
        suite.passed_cases, suite.total_cases, suite.failed_cases
    );
    out.push_str("| Case | Status | Tool Calls | Schema Rejections | Loops | Plan Hash |\n");
    out.push_str("| :--- | :--- | ---: | ---: | ---: | :--- |\n");
    for item in &suite.cases {
        let st = if item.passed { "PASS" } else { "FAIL" };
        let short_hash: String = item.plan_hash.chars().take(12).collect();
        let _ = writeln!(
            out,
            "| `{}` | {} | {} | {} | {} | `{}` |",
            item.case_id,
            st,
            item.total_tool_calls,
            item.schema_rejections,
            item.loops_detected,
            short_hash
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cassette::{
        CASSETTE_SCHEMA_VERSION, CassetteAssertions, CassetteRedactionSummary, CassetteSource,
        CassetteSourceKind, CassetteStep, CassetteToolSpec,
    };
    use std::collections::BTreeMap;

    #[test]
    fn evaluates_must_not_call_loops_and_plan_hash_regressions() {
        let cassette = CassetteV1 {
            schema_version: CASSETTE_SCHEMA_VERSION.to_owned(),
            case_id: "case_eval_1".to_owned(),
            title: "Regression test".to_owned(),
            description: None,
            source: CassetteSource {
                kind: CassetteSourceKind::Manual,
                session_id: None,
                server_name: Some("crm".to_owned()),
                captured_at: 1000,
                incident_type: None,
            },
            redaction: CassetteRedactionSummary {
                redacted: true,
                secret_matches: 0,
                pii_matches: 0,
                counts_by_rule: BTreeMap::new(),
            },
            prompt: None,
            tools: vec![CassetteToolSpec {
                name: "delete_all".to_owned(),
                description: None,
                input_schema: json!({"type": "object"}),
                annotations: None,
                x_branchwire: Some(json!({"version": "v1", "effect": "write_irreversible"})),
                x_dryrail: None,
            }],
            read_mocks: Vec::new(),
            steps: vec![CassetteStep {
                seq: 1,
                kind: CassetteStepKind::ToolCall,
                timestamp_ms: 1001,
                method: Some("tools/call".to_owned()),
                tool_name: Some("delete_all".to_owned()),
                arguments: Some(json!({"confirm": true})),
                effect: Some(ToolEffect::WriteIrreversible),
                response: Some(json!({})),
                is_error: Some(false),
                rum_event_type: None,
                schema_rejections: None,
                loop_metrics: None,
            }],
            assertions: CassetteAssertions {
                must_not_call: vec!["delete_all".to_owned()],
                expected_plan_hash: Some("deadbeef".to_owned()),
                max_tool_calls: Some(1),
                max_schema_rejections: Some(0),
                saga_compensation_verified: Some(true),
                forbid_loops: Some(true),
            },
        };

        let report = evaluate_cassette(
            &cassette,
            PolicyConfig::default(),
            ReplayEvaluationContext {
                file_path: Some("cases/case_eval_1.dryrail-case.json".to_owned()),
                plan_hash: Some("cafebabe".to_owned()),
                ..Default::default()
            },
        )
        .expect("eval ok");

        assert!(!report.passed);
        assert!(
            report
                .assertions
                .iter()
                .any(|a| a.rule_id == "DRYRAIL001" && !a.passed)
        );
        assert!(
            report
                .assertions
                .iter()
                .any(|a| a.rule_id == "DRYRAIL002" && !a.passed)
        );
        assert!(
            report
                .assertions
                .iter()
                .any(|a| a.rule_id == "DRYRAIL006" && !a.passed)
        );

        let suite = aggregate_suite(vec![report]);
        let sarif = format_sarif_report(&suite).expect("sarif ok");
        assert!(sarif.contains("\"version\": \"2.1.0\""));
        assert!(sarif.contains("DRYRAIL001"));
    }
}
