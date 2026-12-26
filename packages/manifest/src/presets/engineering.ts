import { type BranchWireManifestV1, parseManifest } from "../schema.js";
import type { ManifestPreset } from "./types.js";

function m(input: Record<string, unknown>): BranchWireManifestV1 {
  return parseManifest(input);
}

export const GITHUB_V1_PRESET: ManifestPreset = {
  id: "github-v1",
  vendor: "GitHub",
  version: "v1",
  category: "engineering",
  displayName: "GitHub MCP Server",
  officialPackageOrUrl: "github/github-mcp-server",
  description:
    "Manifest for GitHub official MCP server: repo/code/issue/PR reads allowed, issue creation compensated by closing via update_issue, PR merges and file writes strictly irreversible.",
  tools: {
    search_repositories: m({ effect: "read", reviewStatus: "auto_safe" }),
    search_code: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_file_contents: m({ effect: "read", reviewStatus: "auto_safe" }),
    list_issues: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "issue", itemsPointer: "/items", idPointer: "/number" },
    }),
    get_issue: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "issue", targetArgPointer: "/issue_number" },
    }),
    get_pull_request: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "pull_request", targetArgPointer: "/pull_number" },
    }),
    create_issue: m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "issue",
      idPointer: "/number",
      projection: {
        template: {
          number: "{{ $symbolicId }}",
          owner: "{{ args.owner }}",
          repo: "{{ args.repo }}",
          title: "{{ args.title }}",
        },
      },
      compensateWith: {
        tool: "update_issue",
        args: {
          owner: "{{ args.owner }}",
          repo: "{{ args.repo }}",
          issue_number: "{{ result.number }}",
          state: "closed",
        },
      },
      reviewStatus: "approved",
    }),
    update_issue: m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "issue",
      targetArgPointer: "/issue_number",
      preFlightRead: {
        tool: "get_issue",
        args: {
          owner: "{{ args.owner }}",
          repo: "{{ args.repo }}",
          issue_number: "{{ args.issue_number }}",
        },
        assert: [{ pointer: "/number", exists: true }],
        capturePrevious: true,
      },
      reviewStatus: "approved",
    }),
    add_issue_comment: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "issue_comment",
      reviewStatus: "approved",
    }),
    create_pull_request: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "pull_request",
      idPointer: "/number",
      projection: {
        template: {
          number: "{{ $symbolicId }}",
          owner: "{{ args.owner }}",
          repo: "{{ args.repo }}",
          title: "{{ args.title }}",
        },
      },
      reviewStatus: "approved",
    }),
    merge_pull_request: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "pull_request",
      reviewStatus: "approved",
    }),
    create_or_update_file: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "file",
      reviewStatus: "approved",
    }),
  },
};

export const LINEAR_V1_PRESET: ManifestPreset = {
  id: "linear-v1",
  vendor: "Linear",
  version: "v1",
  category: "engineering",
  displayName: "Linear Official MCP",
  officialPackageOrUrl: "https://mcp.linear.app/mcp",
  description:
    "Manifest for Linear official Streamable HTTP MCP: issue/project/team reads allowed, save_issue and create_comment gated as irreversible.",
  tools: {
    list_issues: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "issue", itemsPointer: "/nodes", idPointer: "/id" },
    }),
    get_issue: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "issue", targetArgPointer: "/id" },
    }),
    list_projects: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "project", itemsPointer: "/nodes", idPointer: "/id" },
    }),
    list_teams: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "team", itemsPointer: "/nodes", idPointer: "/id" },
    }),
    save_issue: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "issue",
      reviewStatus: "approved",
    }),
    create_comment: m({
      effect: "write_irreversible",
      operation: "insert",
      entityType: "comment",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          issueId: "{{ args.issueId }}",
          body: "{{ args.body }}",
        },
      },
      reviewStatus: "approved",
    }),
  },
};

export const JIRA_V1_PRESET: ManifestPreset = {
  id: "jira-v1",
  vendor: "Atlassian Jira",
  version: "v1",
  category: "engineering",
  displayName: "Jira MCP (mcp-atlassian)",
  officialPackageOrUrl: "sooperset/mcp-atlassian",
  description:
    "Manifest for Jira MCP: issue retrieval and JQL search allowed, issue creation compensated by jira_delete_issue, transitions and updates gated with pre-flight verification.",
  tools: {
    jira_get_issue: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "jira_issue", targetArgPointer: "/issue_key" },
    }),
    jira_search: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "jira_issue", itemsPointer: "/issues", idPointer: "/key" },
    }),
    jira_get_project_issues: m({ effect: "read", reviewStatus: "auto_safe" }),
    jira_create_issue: m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "jira_issue",
      idPointer: "/key",
      projection: {
        template: {
          key: "{{ $symbolicId }}",
          project_key: "{{ args.project_key }}",
          summary: "{{ args.summary }}",
          issue_type: "{{ args.issue_type }}",
        },
      },
      compensateWith: {
        tool: "jira_delete_issue",
        args: { issue_key: "{{ result.key }}" },
      },
      reviewStatus: "approved",
    }),
    jira_update_issue: m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "jira_issue",
      targetArgPointer: "/issue_key",
      preFlightRead: {
        tool: "jira_get_issue",
        args: { issue_key: "{{ args.issue_key }}" },
        assert: [{ pointer: "/key", exists: true }],
        capturePrevious: true,
      },
      reviewStatus: "approved",
    }),
    jira_transition_issue: m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "jira_issue",
      targetArgPointer: "/issue_key",
      reviewStatus: "approved",
    }),
    jira_add_comment: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "jira_comment",
      reviewStatus: "approved",
    }),
    jira_delete_issue: m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "jira_issue",
      targetArgPointer: "/issue_key",
      reviewStatus: "approved",
    }),
  },
};

export const POSTGRES_V1_PRESET: ManifestPreset = {
  id: "postgres-v1",
  vendor: "PostgreSQL",
  version: "v1",
  category: "engineering",
  displayName: "Postgres MCP Pro",
  officialPackageOrUrl: "crystaldba/postgres-mcp",
  description:
    "Manifest for Postgres MCP Pro: catalog/health/index inspection allowed in shadow; execute_sql and explain_query (which can execute mutating ANALYZE queries) strictly gated as irreversible.",
  tools: {
    list_schemas: m({ effect: "read", reviewStatus: "auto_safe" }),
    list_objects: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_object_details: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_top_queries: m({ effect: "read", reviewStatus: "auto_safe" }),
    analyze_db_health: m({ effect: "read", reviewStatus: "auto_safe" }),
    analyze_query_indexes: m({ effect: "read", reviewStatus: "auto_safe" }),
    analyze_workload_indexes: m({ effect: "read", reviewStatus: "auto_safe" }),
    explain_query: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "query",
      reviewStatus: "approved",
    }),
    execute_sql: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "sql",
      reviewStatus: "approved",
    }),
  },
};

export const NEON_V1_PRESET: ManifestPreset = {
  id: "neon-v1",
  vendor: "Neon",
  version: "v1",
  category: "engineering",
  displayName: "Neon Postgres MCP",
  officialPackageOrUrl: "https://mcp.neon.tech/mcp (@neondatabase/mcp-server-neon)",
  description:
    "Manifest for Neon official MCP server: project/branch/schema discovery allowed, create_branch compensated by delete_branch, SQL execution and migrations strictly irreversible.",
  tools: {
    list_projects: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "project", itemsPointer: "/projects", idPointer: "/id" },
    }),
    describe_project: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "project", targetArgPointer: "/projectId" },
    }),
    describe_branch: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "branch", targetArgPointer: "/branchId" },
    }),
    list_branch_computes: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_connection_string: m({ effect: "read", reviewStatus: "auto_safe" }),
    get_database_tables: m({ effect: "read", reviewStatus: "auto_safe" }),
    describe_table_schema: m({ effect: "read", reviewStatus: "auto_safe" }),
    create_branch: m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "branch",
      idPointer: "/branch/id",
      projection: {
        template: {
          branch: {
            id: "{{ $symbolicId }}",
            name: "{{ args.branchName }}",
          },
        },
      },
      compensateWith: {
        tool: "delete_branch",
        args: {
          projectId: "{{ args.projectId }}",
          branchId: "{{ result.branch.id }}",
        },
      },
      reviewStatus: "approved",
    }),
    delete_branch: m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "branch",
      targetArgPointer: "/branchId",
      reviewStatus: "approved",
    }),
    run_sql: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "sql",
      reviewStatus: "approved",
    }),
    run_sql_transaction: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "sql",
      reviewStatus: "approved",
    }),
    prepare_database_migration: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "migration",
      reviewStatus: "approved",
    }),
    complete_database_migration: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "migration",
      reviewStatus: "approved",
    }),
  },
};

export const ENGINEERING_PRESETS: readonly ManifestPreset[] = [
  GITHUB_V1_PRESET,
  LINEAR_V1_PRESET,
  JIRA_V1_PRESET,
  POSTGRES_V1_PRESET,
  NEON_V1_PRESET,
];
