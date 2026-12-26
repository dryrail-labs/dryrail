//! Wire-speed secret and PII detection and JSON-safe redaction.
//!
//! Uses a two-stage pipeline:
//! 1. An `aho-corasick` SIMD prefilter over literal indicators to skip clean
//!    strings in nanoseconds.
//! 2. Compiled `regex-automata` DFAs + structural validation (such as Luhn
//!    checksums for payment cards) to avoid false positives and guarantee
//!    valid JSON output.

use crate::{CoreError, CoreResult};
use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use regex_automata::meta::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

/// Classification of a redaction rule.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleCategory {
    Secret,
    Pii,
}

/// Configuration controlling which redaction classes run on payloads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct RedactionConfig {
    pub redact_secrets: bool,
    pub redact_pii: bool,
    pub disabled_rules: BTreeSet<String>,
}

impl Default for RedactionConfig {
    fn default() -> Self {
        Self {
            redact_secrets: true,
            redact_pii: true,
            disabled_rules: BTreeSet::new(),
        }
    }
}

/// Summary of redactions applied to a payload without leaking raw values.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RedactionReport {
    pub total_matches: usize,
    pub secret_matches: usize,
    pub pii_matches: usize,
    pub counts_by_rule: BTreeMap<String, usize>,
}

impl RedactionReport {
    pub fn has_secrets(&self) -> bool {
        self.secret_matches > 0
    }

    pub fn has_pii(&self) -> bool {
        self.pii_matches > 0
    }

    pub fn merge(&mut self, other: &Self) {
        self.total_matches += other.total_matches;
        self.secret_matches += other.secret_matches;
        self.pii_matches += other.pii_matches;
        for (rule, count) in &other.counts_by_rule {
            *self.counts_by_rule.entry(rule.clone()).or_insert(0) += count;
        }
    }
}

struct CompiledRule {
    id: &'static str,
    category: RuleCategory,
    placeholder: &'static str,
    regex: Regex,
    needs_luhn: bool,
}

struct BuiltinRules {
    prefilter: AhoCorasick,
    rules: Vec<CompiledRule>,
}

static BUILTIN_RULES: OnceLock<BuiltinRules> = OnceLock::new();

static BUILTIN_ANCHORS: &[&str] = &[
    "sk_live_",
    "sk_test_",
    "rk_live_",
    "rk_test_",
    "sk-ant-",
    "sk-proj-",
    "sk-svcacct-",
    "sk-admin-",
    "AKIA",
    "ASIA",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "github_pat_",
    "AIza",
    "pat-na1-",
    "pat-eu1-",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "eyJ",
    "-----BEGIN",
    "Bearer ",
    "bearer ",
    "@",
];

type RuleSpec = (&'static str, RuleCategory, &'static str, &'static str, bool);

static BUILTIN_RULE_SPECS: &[RuleSpec] = &[
    (
        "PEM_PRIVATE_KEY",
        RuleCategory::Secret,
        "[REDACTED:PRIVATE_KEY]",
        r"-{5}BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-{5}[\s\S]*?-{5}END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-{5}",
        false,
    ),
    (
        "STRIPE_KEY",
        RuleCategory::Secret,
        "[REDACTED:STRIPE_KEY]",
        r"\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b",
        false,
    ),
    (
        "ANTHROPIC_KEY",
        RuleCategory::Secret,
        "[REDACTED:ANTHROPIC_KEY]",
        r"\bsk-ant-(?:api\d{2}-)?[0-9A-Za-z\-_]{20,}\b",
        false,
    ),
    (
        "OPENAI_KEY",
        RuleCategory::Secret,
        "[REDACTED:OPENAI_KEY]",
        r"\bsk-(?:proj|svcacct|admin)-[0-9A-Za-z\-_]{20,}\b",
        false,
    ),
    (
        "AWS_ACCESS_KEY",
        RuleCategory::Secret,
        "[REDACTED:AWS_KEY]",
        r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b",
        false,
    ),
    (
        "GITHUB_TOKEN",
        RuleCategory::Secret,
        "[REDACTED:GITHUB_TOKEN]",
        r"\b(?:gh[pous]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{22,})\b",
        false,
    ),
    (
        "GOOGLE_API_KEY",
        RuleCategory::Secret,
        "[REDACTED:GOOGLE_API_KEY]",
        r"\bAIza[0-9A-Za-z\-_]{35}\b",
        false,
    ),
    (
        "HUBSPOT_PAT",
        RuleCategory::Secret,
        "[REDACTED:HUBSPOT_PAT]",
        r"\bpat-(?:na1|eu1)-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b",
        false,
    ),
    (
        "SLACK_TOKEN",
        RuleCategory::Secret,
        "[REDACTED:SLACK_TOKEN]",
        r"\bxox[bpa]-[0-9A-Za-z\-]{10,}\b",
        false,
    ),
    (
        "JWT_TOKEN",
        RuleCategory::Secret,
        "[REDACTED:JWT]",
        r"\beyJ[0-9A-Za-z_\-]{8,}\.eyJ[0-9A-Za-z_\-]{8,}\.[0-9A-Za-z_\-]{8,}\b",
        false,
    ),
    (
        "BEARER_TOKEN",
        RuleCategory::Secret,
        "Bearer [REDACTED:TOKEN]",
        r"(?i)\bBearer\s+[0-9A-Za-z\-._~+/]{16,}=*",
        false,
    ),
    (
        "EMAIL",
        RuleCategory::Pii,
        "[REDACTED:EMAIL]",
        r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b",
        false,
    ),
    (
        "US_SSN",
        RuleCategory::Pii,
        "[REDACTED:SSN]",
        r"\b\d{3}-\d{2}-\d{4}\b",
        false,
    ),
    (
        "CREDIT_CARD",
        RuleCategory::Pii,
        "[REDACTED:CARD]",
        r"\b(?:\d[ \-]*?){13,19}\b",
        true,
    ),
];

fn build_builtin_rules() -> CoreResult<BuiltinRules> {
    let prefilter = AhoCorasickBuilder::new()
        .match_kind(MatchKind::LeftmostFirst)
        .build(BUILTIN_ANCHORS)
        .map_err(|err| CoreError::InvalidRedactionPattern {
            rule_id: "prefilter".to_owned(),
            message: err.to_string(),
        })?;

    let mut rules = Vec::with_capacity(BUILTIN_RULE_SPECS.len());
    for &(id, category, placeholder, pattern, needs_luhn) in BUILTIN_RULE_SPECS {
        let regex = Regex::new(pattern).map_err(|err| CoreError::InvalidRedactionPattern {
            rule_id: id.to_owned(),
            message: err.to_string(),
        })?;
        rules.push(CompiledRule {
            id,
            category,
            placeholder,
            regex,
            needs_luhn,
        });
    }

    Ok(BuiltinRules { prefilter, rules })
}

fn builtin_rules() -> &'static BuiltinRules {
    BUILTIN_RULES
        .get_or_init(|| build_builtin_rules().expect("builtin redaction rules must compile"))
}

/// Wire-speed secret and PII redactor.
#[derive(Debug, Clone)]
pub struct Redactor {
    config: RedactionConfig,
}

impl Default for Redactor {
    fn default() -> Self {
        Self::new(RedactionConfig::default())
    }
}

impl Redactor {
    pub fn new(config: RedactionConfig) -> Self {
        let _ = builtin_rules();
        Self { config }
    }

    pub fn config(&self) -> &RedactionConfig {
        &self.config
    }

    /// Scans and redacts an arbitrary string, returning the sanitized string and match report.
    pub fn redact_str(&self, input: &str) -> (String, RedactionReport) {
        if input.is_empty() || (!self.config.redact_secrets && !self.config.redact_pii) {
            return (input.to_owned(), RedactionReport::default());
        }

        let rules = builtin_rules();
        let has_anchor = rules.prefilter.is_match(input);
        let has_digit_run = self.config.redact_pii && contains_possible_digits(input);
        if !has_anchor && !has_digit_run {
            return (input.to_owned(), RedactionReport::default());
        }

        let mut current = input.to_owned();
        let mut report = RedactionReport::default();

        for rule in &rules.rules {
            if !self.is_rule_enabled(rule) {
                continue;
            }
            if rule.category == RuleCategory::Secret && !has_anchor {
                continue;
            }
            if rule.needs_luhn && !has_digit_run {
                continue;
            }

            let mut out = String::new();
            let mut last_end = 0;
            let mut matched_any = false;

            for m in rule.regex.find_iter(&current) {
                let slice = &current[m.start()..m.end()];
                if rule.needs_luhn && !passes_luhn(slice) {
                    continue;
                }
                matched_any = true;
                out.push_str(&current[last_end..m.start()]);
                out.push_str(rule.placeholder);
                last_end = m.end();

                report.total_matches += 1;
                match rule.category {
                    RuleCategory::Secret => report.secret_matches += 1,
                    RuleCategory::Pii => report.pii_matches += 1,
                }
                *report.counts_by_rule.entry(rule.id.to_owned()).or_insert(0) += 1;
            }

            if matched_any {
                out.push_str(&current[last_end..]);
                current = out;
            }
        }

        (current, report)
    }

    /// Recursively scans and redacts all string leaves inside a `serde_json::Value`.
    /// Preserves valid JSON structure regardless of content.
    pub fn redact_json_value(&self, value: &mut Value) -> RedactionReport {
        let mut report = RedactionReport::default();
        self.redact_json_recursive(value, &mut report);
        report
    }

    fn redact_json_recursive(&self, value: &mut Value, report: &mut RedactionReport) {
        match value {
            Value::String(s) => {
                let (sanitized, sub_report) = self.redact_str(s);
                if sub_report.total_matches > 0 {
                    *s = sanitized;
                    report.merge(&sub_report);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.redact_json_recursive(item, report);
                }
            }
            Value::Object(map) => {
                for (_key, val) in map.iter_mut() {
                    self.redact_json_recursive(val, report);
                }
            }
            Value::Null | Value::Bool(_) | Value::Number(_) => {}
        }
    }

    fn is_rule_enabled(&self, rule: &CompiledRule) -> bool {
        if self.config.disabled_rules.contains(rule.id) {
            return false;
        }
        match rule.category {
            RuleCategory::Secret => self.config.redact_secrets,
            RuleCategory::Pii => self.config.redact_pii,
        }
    }
}

fn contains_possible_digits(input: &str) -> bool {
    let mut consecutive_or_sep = 0usize;
    let mut digit_count = 0usize;
    for b in input.bytes() {
        if b.is_ascii_digit() {
            digit_count += 1;
            consecutive_or_sep += 1;
            if digit_count >= 9 && consecutive_or_sep >= 11 {
                return true;
            }
        } else if b == b'-' || b == b' ' {
            consecutive_or_sep += 1;
        } else {
            digit_count = 0;
            consecutive_or_sep = 0;
        }
    }
    false
}

fn passes_luhn(candidate: &str) -> bool {
    let digits: Vec<u32> = candidate
        .bytes()
        .filter(u8::is_ascii_digit)
        .map(|b| u32::from(b - b'0'))
        .collect();
    if !(13..=19).contains(&digits.len()) {
        return false;
    }

    let mut sum = 0u32;
    let mut double = false;
    for &digit in digits.iter().rev() {
        let mut val = digit;
        if double {
            val *= 2;
            if val > 9 {
                val -= 9;
            }
        }
        sum += val;
        double = !double;
    }
    sum.is_multiple_of(10)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_secrets_and_pii_without_breaking_json() {
        let redactor = Redactor::default();
        let stripe = ["sk", "_live_", "99887766554433221100aabb"].concat();
        let aws = ["AKIA", "IOSFODNN7EXAMPLE"].concat();
        let mut payload = json!({
            "content": [{
                "type": "text",
                "text": format!("Customer alice@example.com paid using {stripe} and AWS {aws}")
            }],
            "meta": {
                "ssn": "123-45-6789"
            }
        });

        let report = redactor.redact_json_value(&mut payload);
        assert!(report.has_secrets());
        assert!(report.has_pii());
        assert_eq!(report.secret_matches, 2);
        assert_eq!(report.pii_matches, 2);

        let text = payload["content"][0]["text"].as_str().expect("text string");
        assert!(!text.contains(&stripe));
        assert!(!text.contains(&aws));
        assert!(!text.contains("alice@example.com"));
        assert!(text.contains("[REDACTED:EMAIL]"));
        assert!(text.contains("[REDACTED:STRIPE_KEY]"));
        assert!(text.contains("[REDACTED:AWS_KEY]"));
        assert_eq!(payload["meta"]["ssn"], json!("[REDACTED:SSN]"));
    }

    #[test]
    fn skips_non_luhn_digit_sequences_and_redacts_valid_card() {
        let redactor = Redactor::default();
        let valid_card = ["4111", "1111", "1111", "1111"].join("-");
        let invalid_id = "1234-5678-9012-3450";

        let (out, report) = redactor.redact_str(&format!("card={valid_card} order={invalid_id}"));
        assert_eq!(report.pii_matches, 1);
        assert!(out.contains("[REDACTED:CARD]"));
        assert!(out.contains(invalid_id));
    }

    #[test]
    fn fast_path_leaves_clean_payloads_untouched() {
        let redactor = Redactor::default();
        let input = "Fetched 12 catalog products from local sqlite store in 2ms";
        let (out, report) = redactor.redact_str(input);
        assert_eq!(out, input);
        assert_eq!(report.total_matches, 0);
    }
}
