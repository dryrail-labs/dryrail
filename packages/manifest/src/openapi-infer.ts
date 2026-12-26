import { ManifestError } from "./errors.js";
import type { McpToolDefinition } from "./schema.js";

const HTTP_METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(root: Record<string, unknown>, node: unknown, seen: Set<string>): unknown {
  if (!isPlainRecord(node)) return node;
  const ref = node["$ref"];
  if (typeof ref !== "string" || !ref.startsWith("#/")) return node;
  if (seen.has(ref)) return {};
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  const segments = ref
    .slice(2)
    .split("/")
    .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
  let current: unknown = root;
  for (const seg of segments) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, seg)) {
      return node;
    }
    current = current[seg];
  }
  return resolveRef(root, current, nextSeen);
}

function resolveSchemaDeep(
  root: Record<string, unknown>,
  schema: unknown,
  seen: Set<string> = new Set(),
): Record<string, unknown> {
  const resolved = resolveRef(root, schema, seen);
  if (!isPlainRecord(resolved)) return { type: "object", additionalProperties: true };

  const nextSeen =
    typeof resolved["$ref"] === "string" ? new Set([...seen, resolved["$ref"]]) : seen;
  const out: Record<string, unknown> = { ...resolved };
  delete out["$ref"];

  if (isPlainRecord(out["properties"])) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(out["properties"])) {
      const resolvedProp = resolveRef(root, val, nextSeen);
      props[key] = isPlainRecord(resolvedProp) ? resolvedProp : val;
    }
    out["properties"] = props;
  }

  if (Array.isArray(out["allOf"])) {
    const mergedProps: Record<string, unknown> = isPlainRecord(out["properties"])
      ? { ...out["properties"] }
      : {};
    const mergedReq = new Set<string>(
      Array.isArray(out["required"])
        ? out["required"].filter((r): r is string => typeof r === "string")
        : [],
    );
    for (const part of out["allOf"]) {
      const resolvedPart = resolveSchemaDeep(root, part, nextSeen);
      if (isPlainRecord(resolvedPart["properties"])) {
        Object.assign(mergedProps, resolvedPart["properties"]);
      }
      if (Array.isArray(resolvedPart["required"])) {
        for (const req of resolvedPart["required"]) {
          if (typeof req === "string") mergedReq.add(req);
        }
      }
    }
    delete out["allOf"];
    out["type"] = "object";
    out["properties"] = mergedProps;
    if (mergedReq.size > 0) {
      out["required"] = [...mergedReq];
    }
  }

  return out;
}

function sanitizeToolName(raw: string): string {
  const snake = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return snake.length > 0 ? snake : "unnamed_operation";
}

function deriveToolNameFromRoute(method: HttpMethod, pathStr: string): string {
  const segments = pathStr
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => (s.startsWith("{") && s.endsWith("}") ? `by_${s.slice(1, -1)}` : s))
    .map((s) => sanitizeToolName(s));

  const verb =
    method === "get" || method === "head"
      ? pathStr.includes("{")
        ? "get"
        : "list"
      : method === "post"
        ? "create"
        : method === "put" || method === "patch"
          ? "update"
          : "delete";

  return sanitizeToolName(`${verb}_${segments.join("_")}`);
}

function extractOutputSchema(
  root: Record<string, unknown>,
  operation: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const responses = operation["responses"];
  if (!isPlainRecord(responses)) return undefined;
  for (const status of ["200", "201", "202"]) {
    const resp = resolveRef(root, responses[status], new Set());
    if (!isPlainRecord(resp)) continue;
    const content = resp["content"];
    if (isPlainRecord(content) && isPlainRecord(content["application/json"])) {
      const schema = content["application/json"]["schema"];
      if (schema !== undefined) {
        return resolveSchemaDeep(root, schema);
      }
    }
    if (resp["schema"] !== undefined) {
      return resolveSchemaDeep(root, resp["schema"]);
    }
  }
  return undefined;
}

/**
 * Checks whether a parsed JSON/YAML document looks like an OpenAPI 3.x or Swagger 2.0 specification.
 */
export function isOpenApiDocument(doc: unknown): doc is Record<string, unknown> {
  if (!isPlainRecord(doc)) return false;
  return (
    (typeof doc["openapi"] === "string" || typeof doc["swagger"] === "string") &&
    isPlainRecord(doc["paths"])
  );
}

/**
 * Converts an OpenAPI 3.0/3.1 or Swagger 2.0 document into normalized MCP `McpToolDefinition[]` entries.
 */
export function convertOpenApiToMcpTools(spec: unknown): McpToolDefinition[] {
  if (!isOpenApiDocument(spec)) {
    throw new ManifestError(
      "BW_MANIFEST_INVALID",
      'Document is not a valid OpenAPI 3.x or Swagger 2.0 specification (missing "openapi"/"swagger" and "paths").',
    );
  }

  const paths = spec["paths"] as Record<string, unknown>;
  const tools: McpToolDefinition[] = [];
  const seenNames = new Set<string>();

  for (const [pathKey, rawPathItem] of Object.entries(paths)) {
    const pathItem = resolveRef(spec, rawPathItem, new Set());
    if (!isPlainRecord(pathItem)) continue;

    const sharedParams = Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : [];

    for (const method of HTTP_METHODS) {
      const rawOp = pathItem[method];
      if (!isPlainRecord(rawOp)) continue;

      const rawName =
        typeof rawOp["operationId"] === "string" && rawOp["operationId"].trim().length > 0
          ? sanitizeToolName(rawOp["operationId"])
          : deriveToolNameFromRoute(method, pathKey);

      let toolName = rawName;
      let suffix = 2;
      while (seenNames.has(toolName)) {
        toolName = `${rawName}_${String(suffix++)}`;
      }
      seenNames.add(toolName);

      const properties: Record<string, unknown> = {};
      const required = new Set<string>();

      const opParams = Array.isArray(rawOp["parameters"]) ? rawOp["parameters"] : [];
      for (const rawParam of [...sharedParams, ...opParams]) {
        const param = resolveRef(spec, rawParam, new Set());
        if (!isPlainRecord(param) || typeof param["name"] !== "string") continue;
        const paramName = param["name"];
        const paramSchema = isPlainRecord(param["schema"])
          ? resolveSchemaDeep(spec, param["schema"])
          : { type: typeof param["type"] === "string" ? param["type"] : "string" };
        properties[paramName] = paramSchema;
        if (param["required"] === true || param["in"] === "path") {
          required.add(paramName);
        }
      }

      if (isPlainRecord(rawOp["requestBody"])) {
        const reqBody = resolveRef(spec, rawOp["requestBody"], new Set());
        if (isPlainRecord(reqBody) && isPlainRecord(reqBody["content"])) {
          const jsonContent = reqBody["content"]["application/json"];
          if (isPlainRecord(jsonContent) && jsonContent["schema"] !== undefined) {
            const bodySchema = resolveSchemaDeep(spec, jsonContent["schema"]);
            if (isPlainRecord(bodySchema["properties"])) {
              Object.assign(properties, bodySchema["properties"]);
            }
            if (Array.isArray(bodySchema["required"])) {
              for (const req of bodySchema["required"]) {
                if (typeof req === "string") required.add(req);
              }
            }
          }
        }
      }

      const inputSchema: Record<string, unknown> = {
        type: "object",
        properties,
        ...(required.size > 0 ? { required: [...required] } : {}),
        additionalProperties: false,
      };

      const outputSchema = extractOutputSchema(spec, rawOp);
      const description =
        typeof rawOp["summary"] === "string"
          ? rawOp["summary"]
          : typeof rawOp["description"] === "string"
            ? rawOp["description"]
            : `${method.toUpperCase()} ${pathKey}`;

      const annotations =
        method === "get" || method === "head"
          ? { readOnlyHint: true, destructiveHint: false }
          : method === "delete"
            ? { readOnlyHint: false, destructiveHint: true }
            : { readOnlyHint: false };

      tools.push({
        name: toolName,
        description,
        inputSchema,
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        annotations,
      });
    }
  }

  return tools;
}
