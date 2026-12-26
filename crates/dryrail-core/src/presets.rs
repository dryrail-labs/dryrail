//! Curated built-in `x-dryrail` manifest presets and conservative Rust-native
//! `tools/list` manifest generation for zero-friction onboarding in `dryrail`.

use crate::policy::{ToolEffect, infer_tool_effect};
use serde::Serialize;
use serde_json::{Map, Value, json};

/// Static tool definition inside a curated built-in preset.
#[derive(Debug, Clone, Copy)]
pub struct PresetToolEntry {
    pub name: &'static str,
    pub effect: ToolEffect,
    pub compensate_with: Option<&'static str>,
}

/// Curated built-in MCP server manifest preset.
#[derive(Debug, Clone, Copy)]
pub struct BuiltinPreset {
    pub id: &'static str,
    pub vendor: &'static str,
    pub category: &'static str,
    pub official_source: &'static str,
    pub description: &'static str,
    pub tools: &'static [PresetToolEntry],
}

/// Concise summary of a built-in preset for CLI listing (`dryrail init --list-presets`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltinPresetSummary {
    pub id: &'static str,
    pub vendor: &'static str,
    pub category: &'static str,
    pub official_source: &'static str,
    pub description: &'static str,
    pub tool_count: usize,
    pub read_count: usize,
    pub write_compensatable_count: usize,
    pub write_irreversible_count: usize,
}

const fn r(name: &'static str) -> PresetToolEntry {
    PresetToolEntry {
        name,
        effect: ToolEffect::Read,
        compensate_with: None,
    }
}

const fn wc(name: &'static str, compensate_with: &'static str) -> PresetToolEntry {
    PresetToolEntry {
        name,
        effect: ToolEffect::WriteCompensatable,
        compensate_with: Some(compensate_with),
    }
}

const fn wi(name: &'static str) -> PresetToolEntry {
    PresetToolEntry {
        name,
        effect: ToolEffect::WriteIrreversible,
        compensate_with: None,
    }
}

pub const BUILTIN_PRESETS: &[BuiltinPreset] = &[
    BuiltinPreset {
        id: "stripe-v1",
        vendor: "Stripe",
        category: "revenue",
        official_source: "https://mcp.stripe.com (@stripe/agent-toolkit)",
        description: "Revenue-safe Stripe MCP manifest: reads allowed, charges/refunds/cancellations gated as irreversible.",
        tools: &[
            r("retrieve_balance"),
            r("list_customers"),
            wi("create_customer"),
            r("list_products"),
            wi("create_product"),
            r("list_prices"),
            wi("create_price"),
            r("list_payment_intents"),
            wi("create_payment_link"),
            r("list_invoices"),
            wi("create_invoice"),
            wi("create_invoice_item"),
            wi("finalize_invoice"),
            r("list_subscriptions"),
            wi("cancel_subscription"),
            wi("create_refund"),
            wi("create_coupon"),
        ],
    },
    BuiltinPreset {
        id: "hubspot-v1",
        vendor: "HubSpot",
        category: "revenue",
        official_source: "@hubspot/mcp-server",
        description: "HubSpot CRM MCP manifest: read/search/association discovery allowed, batch writes and engagements gated.",
        tools: &[
            r("hubspot-get-user-details"),
            r("hubspot-get-schemas"),
            r("hubspot-list-objects"),
            r("hubspot-search-objects"),
            r("hubspot-batch-read-objects"),
            r("hubspot-list-associations"),
            r("hubspot-get-association-definitions"),
            wi("hubspot-batch-create-objects"),
            wi("hubspot-batch-update-objects"),
            wi("hubspot-create-engagement"),
            wi("hubspot-update-engagement"),
            wi("hubspot-create-association"),
        ],
    },
    BuiltinPreset {
        id: "postgres-v1",
        vendor: "PostgreSQL",
        category: "engineering",
        official_source: "crystaldba/postgres-mcp",
        description: "Postgres MCP Pro manifest: catalog/health/index inspection allowed, execute_sql and explain_query gated.",
        tools: &[
            r("list_schemas"),
            r("list_objects"),
            r("get_object_details"),
            r("get_top_queries"),
            r("analyze_db_health"),
            r("analyze_query_indexes"),
            r("analyze_workload_indexes"),
            wi("explain_query"),
            wi("execute_sql"),
        ],
    },
    BuiltinPreset {
        id: "neon-v1",
        vendor: "Neon",
        category: "engineering",
        official_source: "https://mcp.neon.tech/mcp (@neondatabase/mcp-server-neon)",
        description: "Neon Postgres MCP manifest: project/branch/schema reads allowed, create_branch compensated by delete_branch, SQL/migrations gated.",
        tools: &[
            r("list_projects"),
            r("describe_project"),
            r("describe_branch"),
            r("list_branch_computes"),
            r("get_connection_string"),
            r("get_database_tables"),
            r("describe_table_schema"),
            wc("create_branch", "delete_branch"),
            wi("delete_branch"),
            wi("run_sql"),
            wi("run_sql_transaction"),
            wi("prepare_database_migration"),
            wi("complete_database_migration"),
        ],
    },
    BuiltinPreset {
        id: "github-v1",
        vendor: "GitHub",
        category: "engineering",
        official_source: "github/github-mcp-server",
        description: "GitHub MCP manifest: repo/code/issue/PR reads allowed, create_issue compensated by update_issue, merges and file writes gated.",
        tools: &[
            r("search_repositories"),
            r("search_code"),
            r("get_file_contents"),
            r("list_issues"),
            r("get_issue"),
            r("get_pull_request"),
            wc("create_issue", "update_issue"),
            wi("update_issue"),
            wi("add_issue_comment"),
            wi("create_pull_request"),
            wi("merge_pull_request"),
            wi("create_or_update_file"),
        ],
    },
    BuiltinPreset {
        id: "linear-v1",
        vendor: "Linear",
        category: "engineering",
        official_source: "https://mcp.linear.app/mcp",
        description: "Linear MCP manifest: issue/project/team reads allowed, save_issue and create_comment gated as irreversible.",
        tools: &[
            r("list_issues"),
            r("get_issue"),
            r("list_projects"),
            r("list_teams"),
            wi("save_issue"),
            wi("create_comment"),
        ],
    },
    BuiltinPreset {
        id: "shopify-v1",
        vendor: "Shopify",
        category: "revenue",
        official_source: "https://{shop}.myshopify.com/api/ucp/mcp",
        description: "Shopify Storefront & UCP MCP manifest: catalog/cart/policy reads allowed, cart mutations gated.",
        tools: &[
            r("search_catalog"),
            r("get_cart"),
            wi("update_cart"),
            r("search_shop_policies_and_faqs"),
        ],
    },
    BuiltinPreset {
        id: "zendesk-v1",
        vendor: "Zendesk",
        category: "revenue",
        official_source: "reminia/zendesk-mcp-server",
        description: "Zendesk Support MCP manifest: ticket/comment reads allowed, ticket mutations gated.",
        tools: &[
            r("get_ticket"),
            r("get_ticket_comments"),
            r("search"),
            wi("create_ticket"),
            wi("update_ticket"),
        ],
    },
    BuiltinPreset {
        id: "slack-v1",
        vendor: "Slack",
        category: "operations",
        official_source: "@modelcontextprotocol/server-slack",
        description: "Slack MCP manifest: channel/history/user reads allowed, messages and reactions gated as irreversible.",
        tools: &[
            r("slack_list_channels"),
            r("slack_get_channel_history"),
            r("slack_get_thread_replies"),
            r("slack_get_users"),
            r("slack_get_user_profile"),
            wi("slack_post_message"),
            wi("slack_reply_to_thread"),
            wi("slack_add_reaction"),
        ],
    },
    BuiltinPreset {
        id: "resend-v1",
        vendor: "Resend",
        category: "operations",
        official_source: "resend/resend-mcp",
        description: "Resend Email MCP manifest: audience/contact creation paired with delete compensation, send-email strictly irreversible.",
        tools: &[
            r("list-audiences"),
            r("get-email"),
            wi("send-email"),
            wc("create-audience", "remove-audience"),
            wi("remove-audience"),
            wc("create-contact", "remove-contact"),
            wi("remove-contact"),
        ],
    },
    BuiltinPreset {
        id: "notion-v1",
        vendor: "Notion",
        category: "operations",
        official_source: "makenotion/notion-mcp-server",
        description: "Notion MCP manifest: search/page/block reads allowed, page/comment/block mutations gated.",
        tools: &[
            r("API-post-search"),
            r("API-retrieve-a-page"),
            r("API-get-block-children"),
            wi("API-post-page"),
            wi("API-patch-page"),
            wi("API-patch-block-children"),
            wi("API-create-a-comment"),
        ],
    },
    BuiltinPreset {
        id: "google-calendar-v1",
        vendor: "Google Calendar",
        category: "operations",
        official_source: "nspady/google-calendar-mcp",
        description: "Google Calendar MCP manifest: list/get/freebusy reads allowed, create-event compensated by delete-event.",
        tools: &[
            r("list-calendars"),
            r("list-events"),
            r("get-event"),
            r("get-freebusy"),
            wc("create-event", "delete-event"),
            wi("update-event"),
            wi("delete-event"),
        ],
    },
    BuiltinPreset {
        id: "jira-v1",
        vendor: "Atlassian Jira",
        category: "engineering",
        official_source: "sooperset/mcp-atlassian",
        description: "Jira MCP manifest: search/get reads allowed, jira_create_issue compensated by jira_delete_issue.",
        tools: &[
            r("jira_get_issue"),
            r("jira_search"),
            r("jira_get_project_issues"),
            wc("jira_create_issue", "jira_delete_issue"),
            wi("jira_update_issue"),
            wi("jira_transition_issue"),
            wi("jira_add_comment"),
            wi("jira_delete_issue"),
        ],
    },
];

/// Looks up a built-in preset by ID (case-insensitive, e.g. `"stripe-v1"`).
pub fn get_builtin_preset(preset_id: &str) -> Option<&'static BuiltinPreset> {
    let normalized = preset_id.trim().to_ascii_lowercase();
    BUILTIN_PRESETS.iter().find(|p| p.id == normalized)
}

/// Lists concise summaries of all built-in presets.
pub fn list_builtin_presets() -> Vec<BuiltinPresetSummary> {
    BUILTIN_PRESETS
        .iter()
        .map(|preset| {
            let mut read_count = 0usize;
            let mut write_compensatable_count = 0usize;
            let mut write_irreversible_count = 0usize;
            for tool in preset.tools {
                match tool.effect {
                    ToolEffect::Read => read_count += 1,
                    ToolEffect::WriteCompensatable => write_compensatable_count += 1,
                    ToolEffect::WriteIrreversible | ToolEffect::BranchNative => {
                        write_irreversible_count += 1;
                    }
                }
            }
            BuiltinPresetSummary {
                id: preset.id,
                vendor: preset.vendor,
                category: preset.category,
                official_source: preset.official_source,
                description: preset.description,
                tool_count: preset.tools.len(),
                read_count,
                write_compensatable_count,
                write_irreversible_count,
            }
        })
        .collect()
}

/// Renders a built-in preset as a `DryRailConfig` JSON document (`x-dryrail` config v1).
pub fn render_preset_config_json(preset: &BuiltinPreset, server_id: Option<&str>) -> Value {
    let effective_server_id = server_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(preset.id);

    let mut tools_map = Map::new();
    for entry in preset.tools {
        let mut obj = Map::new();
        obj.insert("version".to_owned(), json!("v1"));
        obj.insert(
            "effect".to_owned(),
            serde_json::to_value(entry.effect).unwrap_or_else(|_| json!("write_irreversible")),
        );
        if let Some(comp) = entry.compensate_with {
            obj.insert(
                "compensateWith".to_owned(),
                json!({ "tool": comp, "args": { "id": "{{ result.id }}" } }),
            );
        }
        obj.insert(
            "reviewStatus".to_owned(),
            json!(if entry.effect == ToolEffect::Read {
                "auto_safe"
            } else {
                "approved"
            }),
        );
        tools_map.insert(entry.name.to_owned(), Value::Object(obj));
    }

    json!({
        "$schema": "https://dryrail.com/schemas/x-dryrail.v1.json",
        "version": "v1",
        "defaultMode": "shadow",
        "servers": {
            effective_server_id: {
                "preset": preset.id,
                "tools": Value::Object(tools_map),
            }
        }
    })
}

fn has_mutating_prefix(tool_name: &str) -> bool {
    let lower = tool_name
        .rsplit("__")
        .next()
        .unwrap_or(tool_name)
        .replace('-', "_");
    let mut normalized = String::with_capacity(lower.len() + 4);
    let mut prev_lower = false;
    for ch in lower.chars() {
        if ch.is_ascii_uppercase() {
            if prev_lower && !normalized.ends_with('_') {
                normalized.push('_');
            }
            normalized.push(ch.to_ascii_lowercase());
            prev_lower = false;
        } else {
            normalized.push(ch.to_ascii_lowercase());
            prev_lower = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        }
    }
    [
        "delete_", "remove_", "drop_", "destroy_", "purge_", "truncate_", "send_", "charge_",
        "refund_", "transfer_", "payout_", "execute_", "run_", "commit_", "publish_", "post_",
        "emit_", "cancel_", "void_", "revoke_", "grant_", "capture_", "confirm_", "finalize_",
        "submit_", "trigger_", "merge_", "create_", "update_", "upsert_", "set_", "put_",
        "patch_", "insert_", "write_", "add_", "assign_", "reserve_", "open_", "register_",
        "save_",
    ]
    .iter()
    .any(|prefix| normalized.starts_with(prefix))
}

/// Infers a conservative `DryRailConfig` JSON document directly from an MCP `tools/list` array.
pub fn infer_config_from_tools_array(
    server_id: &str,
    tools: &[Value],
    upstream_url: Option<&str>,
) -> Value {
    let mut tools_map = Map::new();
    for tool in tools {
        let Some(name) = tool.get("name").and_then(Value::as_str) else {
            continue;
        };

        let annotations = tool.get("annotations").and_then(Value::as_object);
        let destructive_hint = annotations
            .and_then(|a| a.get("destructiveHint"))
            .and_then(Value::as_bool)
            == Some(true);
        let read_only_hint = annotations
            .and_then(|a| a.get("readOnlyHint"))
            .and_then(Value::as_bool)
            == Some(true);

        let heuristic = infer_tool_effect(name);
        let effect = if destructive_hint {
            ToolEffect::WriteIrreversible
        } else if read_only_hint && !has_mutating_prefix(name) {
            ToolEffect::Read
        } else {
            heuristic
        };

        let review_status = if effect == ToolEffect::Read {
            "auto_safe"
        } else {
            "needs_human_review"
        };

        let mut entry = Map::new();
        entry.insert("version".to_owned(), json!("v1"));
        entry.insert(
            "effect".to_owned(),
            serde_json::to_value(effect).unwrap_or_else(|_| json!("write_irreversible")),
        );
        entry.insert("reviewStatus".to_owned(), json!(review_status));
        if effect != ToolEffect::Read {
            entry.insert("operation".to_owned(), json!("action"));
        }
        tools_map.insert(name.to_owned(), Value::Object(entry));
    }

    let mut server_obj = Map::new();
    if let Some(url) = upstream_url {
        server_obj.insert("url".to_owned(), json!(url));
    }
    server_obj.insert("tools".to_owned(), Value::Object(tools_map));

    json!({
        "$schema": "https://dryrail.com/schemas/x-dryrail.v1.json",
        "version": "v1",
        "defaultMode": "shadow",
        "servers": {
            server_id: Value::Object(server_obj)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exposes_all_13_presets_and_renders_valid_configs() {
        assert_eq!(BUILTIN_PRESETS.len(), 13);
        for required in [
            "stripe-v1",
            "hubspot-v1",
            "postgres-v1",
            "neon-v1",
            "github-v1",
            "linear-v1",
            "shopify-v1",
        ] {
            let preset = get_builtin_preset(required).expect("required preset must exist");
            let rendered = render_preset_config_json(preset, None);
            assert_eq!(rendered["version"], json!("v1"));
            assert!(rendered["servers"][required]["tools"].is_object());
        }
    }

    #[test]
    fn infers_fail_closed_config_from_tools_list() {
        let tools = vec![
            json!({ "name": "list_customers", "annotations": { "readOnlyHint": true } }),
            json!({ "name": "createCustomer", "annotations": { "readOnlyHint": false } }),
            json!({ "name": "send-email", "annotations": { "readOnlyHint": true, "destructiveHint": true } }),
        ];
        let cfg = infer_config_from_tools_array("crm", &tools, None);
        assert_eq!(
            cfg["servers"]["crm"]["tools"]["list_customers"]["effect"],
            json!("read")
        );
        assert_eq!(
            cfg["servers"]["crm"]["tools"]["createCustomer"]["effect"],
            json!("write_compensatable")
        );
        assert_eq!(
            cfg["servers"]["crm"]["tools"]["send-email"]["effect"],
            json!("write_irreversible")
        );
    }
}
