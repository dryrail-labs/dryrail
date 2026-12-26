import { type BranchWireManifestV1, parseManifest } from "../schema.js";
import type { ManifestPreset } from "./types.js";

function m(input: Record<string, unknown>): BranchWireManifestV1 {
  return parseManifest(input);
}

export const SLACK_V1_PRESET: ManifestPreset = {
  id: "slack-v1",
  vendor: "Slack",
  version: "v1",
  category: "operations",
  displayName: "Slack MCP",
  officialPackageOrUrl: "@modelcontextprotocol/server-slack",
  description:
    "Manifest for Slack MCP: channel/history/user lookups allowed in shadow, posting messages, thread replies, and reactions strictly irreversible.",
  tools: {
    slack_list_channels: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "channel", itemsPointer: "/channels", idPointer: "/id" },
    }),
    slack_get_channel_history: m({ effect: "read", reviewStatus: "auto_safe" }),
    slack_get_thread_replies: m({ effect: "read", reviewStatus: "auto_safe" }),
    slack_get_users: m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "user", itemsPointer: "/members", idPointer: "/id" },
    }),
    slack_get_user_profile: m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "user", targetArgPointer: "/user_id" },
    }),
    slack_post_message: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "message",
      reviewStatus: "approved",
    }),
    slack_reply_to_thread: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "message",
      reviewStatus: "approved",
    }),
    slack_add_reaction: m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "reaction",
      reviewStatus: "approved",
    }),
  },
};

export const RESEND_V1_PRESET: ManifestPreset = {
  id: "resend-v1",
  vendor: "Resend",
  version: "v1",
  category: "operations",
  displayName: "Resend Email MCP",
  officialPackageOrUrl: "resend/resend-mcp",
  description:
    "Manifest for Resend official MCP: audience/contact creation paired with clean delete compensation, send-email strictly irreversible.",
  tools: {
    "list-audiences": m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "audience", itemsPointer: "/data", idPointer: "/id" },
    }),
    "get-email": m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "email", targetArgPointer: "/id" },
    }),
    "send-email": m({
      effect: "write_irreversible",
      operation: "action",
      entityType: "email",
      reviewStatus: "approved",
    }),
    "create-audience": m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "audience",
      idPointer: "/id",
      projection: {
        template: { id: "{{ $symbolicId }}", name: "{{ args.name }}" },
      },
      compensateWith: {
        tool: "remove-audience",
        args: { id: "{{ result.id }}" },
      },
      reviewStatus: "approved",
    }),
    "remove-audience": m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "audience",
      targetArgPointer: "/id",
      reviewStatus: "approved",
    }),
    "create-contact": m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "contact",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          audienceId: "{{ args.audienceId }}",
          email: "{{ args.email }}",
        },
      },
      compensateWith: {
        tool: "remove-contact",
        args: { audienceId: "{{ args.audienceId }}", contactId: "{{ result.id }}" },
      },
      reviewStatus: "approved",
    }),
    "remove-contact": m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "contact",
      targetArgPointer: "/contactId",
      reviewStatus: "approved",
    }),
  },
};

export const NOTION_V1_PRESET: ManifestPreset = {
  id: "notion-v1",
  vendor: "Notion",
  version: "v1",
  category: "operations",
  displayName: "Notion MCP",
  officialPackageOrUrl: "@notionhq/notion-mcp-server",
  description:
    "Manifest for Notion official MCP v2: search and page/block reads allowed, page creation compensated by trashing via API-patch-page.",
  tools: {
    "API-post-search": m({ effect: "read", reviewStatus: "auto_safe" }),
    "API-retrieve-a-page": m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "page", targetArgPointer: "/page_id" },
    }),
    "API-query-data-source": m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "page", itemsPointer: "/results", idPointer: "/id" },
    }),
    "API-get-block-children": m({ effect: "read", reviewStatus: "auto_safe" }),
    "API-post-page": m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "page",
      idPointer: "/id",
      projection: {
        template: { id: "{{ $symbolicId }}", parent: "{{ args.parent }}" },
      },
      compensateWith: {
        tool: "API-patch-page",
        args: { page_id: "{{ result.id }}", in_trash: true },
      },
      reviewStatus: "approved",
    }),
    "API-patch-page": m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "page",
      targetArgPointer: "/page_id",
      preFlightRead: {
        tool: "API-retrieve-a-page",
        args: { page_id: "{{ args.page_id }}" },
        assert: [{ pointer: "/id", exists: true }],
        capturePrevious: true,
      },
      reviewStatus: "approved",
    }),
    "API-patch-block-children": m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "block",
      targetArgPointer: "/block_id",
      reviewStatus: "approved",
    }),
  },
};

export const GOOGLE_CALENDAR_V1_PRESET: ManifestPreset = {
  id: "google-calendar-v1",
  vendor: "Google Calendar",
  version: "v1",
  category: "operations",
  displayName: "Google Calendar MCP",
  officialPackageOrUrl: "@cocal/google-calendar-mcp",
  description:
    "Manifest for Google Calendar MCP: calendar/event/freebusy reads allowed, event creation compensated by delete-event.",
  tools: {
    "list-calendars": m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "calendar", itemsPointer: "/items", idPointer: "/id" },
    }),
    "list-events": m({
      effect: "read",
      reviewStatus: "auto_safe",
      listSemantics: { entityType: "event", itemsPointer: "/items", idPointer: "/id" },
    }),
    "get-event": m({
      effect: "read",
      reviewStatus: "auto_safe",
      readSemantics: { entityType: "event", targetArgPointer: "/eventId" },
    }),
    "get-freebusy": m({ effect: "read", reviewStatus: "auto_safe" }),
    "create-event": m({
      effect: "write_compensatable",
      operation: "insert",
      entityType: "event",
      idPointer: "/id",
      projection: {
        template: {
          id: "{{ $symbolicId }}",
          calendarId: "{{ args.calendarId }}",
          summary: "{{ args.summary }}",
        },
      },
      compensateWith: {
        tool: "delete-event",
        args: { calendarId: "{{ args.calendarId }}", eventId: "{{ result.id }}" },
      },
      reviewStatus: "approved",
    }),
    "update-event": m({
      effect: "write_irreversible",
      operation: "update",
      entityType: "event",
      targetArgPointer: "/eventId",
      preFlightRead: {
        tool: "get-event",
        args: { calendarId: "{{ args.calendarId }}", eventId: "{{ args.eventId }}" },
        assert: [{ pointer: "/id", exists: true }],
        capturePrevious: true,
      },
      reviewStatus: "approved",
    }),
    "delete-event": m({
      effect: "write_irreversible",
      operation: "delete",
      entityType: "event",
      targetArgPointer: "/eventId",
      reviewStatus: "approved",
    }),
  },
};

export const OPERATIONS_PRESETS: readonly ManifestPreset[] = [
  SLACK_V1_PRESET,
  RESEND_V1_PRESET,
  NOTION_V1_PRESET,
  GOOGLE_CALENDAR_V1_PRESET,
];
