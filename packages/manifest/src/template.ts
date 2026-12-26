import { ManifestError, type ManifestIssue } from "./errors.js";
import {
  FORBIDDEN_OBJECT_KEYS,
  formatJsonPointer,
  getByJsonPointer,
  parseJsonPointer,
} from "./json-pointer.js";

/**
 * Supported roots for `{{ ... }}` manifest template expressions.
 */
export type TemplateRoot = "args" | "result" | "previous" | "$symbolicId";

export interface TemplateContext {
  readonly args?: unknown;
  readonly result?: unknown;
  readonly previous?: unknown;
  readonly symbolicId?: string;
}

export type MissingStrategy = "error" | "omit" | "null";

export interface EvaluateTemplateOptions {
  readonly missingStrategy?: MissingStrategy;
}

export type CompiledTemplateExpr =
  | { readonly kind: "symbolicId"; readonly raw: string }
  | {
      readonly kind: "pointer";
      readonly root: "args" | "result" | "previous";
      readonly pointer: string;
      readonly raw: string;
    };

type StringSegment =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "expr"; readonly expr: CompiledTemplateExpr };

const DOT_SEGMENT_PATTERN = /^[A-Za-z0-9_$-]+$/;
const OBJECT_ROOTS = new Set(["args", "result", "previous"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Parses a single template expression inside `{{ ... }}` into a validated pointer/symbol AST.
 * Never uses `eval` or dynamic code execution.
 */
export function parseTemplateExpression(rawExpression: string): CompiledTemplateExpr {
  const expr = rawExpression.trim();
  if (expr.length === 0) {
    throw new ManifestError("BW_TEMPLATE_SYNTAX_ERROR", 'Empty template expression "{{ }}".');
  }

  if (expr === "$symbolicId") {
    return { kind: "symbolicId", raw: expr };
  }

  if (/\s/.test(expr)) {
    throw new ManifestError(
      "BW_TEMPLATE_SYNTAX_ERROR",
      `Whitespace is not allowed inside template expression "{{ ${expr} }}".`,
    );
  }

  // Form 1: <root>:/<rfc6901-pointer> (or <root>: for root pointer "")
  const colonIdx = expr.indexOf(":");
  if (colonIdx !== -1) {
    const root = expr.slice(0, colonIdx);
    const pointer = expr.slice(colonIdx + 1);
    if (!OBJECT_ROOTS.has(root)) {
      throw new ManifestError(
        "BW_TEMPLATE_SYNTAX_ERROR",
        `Unknown template root "${root}" in "{{ ${expr} }}". Allowed roots: args, result, previous, $symbolicId.`,
      );
    }
    // parseJsonPointer validates RFC 6901 syntax and rejects __proto__/constructor/prototype.
    parseJsonPointer(pointer);
    return {
      kind: "pointer",
      root: root as "args" | "result" | "previous",
      pointer,
      raw: expr,
    };
  }

  // Reject characters associated with JS expressions, function calls, bracket access, or operators.
  if (/[()[\]{};,=+\-*?!&|<>`'"]/.test(expr.replace(/-/g, ""))) {
    throw new ManifestError(
      "BW_TEMPLATE_SYNTAX_ERROR",
      `Unsupported syntax in template expression "{{ ${expr} }}". Only "$symbolicId", "<root>.<dotPath>", or "<root>:/<jsonPointer>" are allowed.`,
    );
  }

  // Form 2: <root> or <root>.<seg1>.<seg2>...
  const dotParts = expr.split(".");
  const root = dotParts[0] ?? "";
  if (!OBJECT_ROOTS.has(root)) {
    throw new ManifestError(
      "BW_TEMPLATE_SYNTAX_ERROR",
      `Unknown template root "${root}" in "{{ ${expr} }}". Allowed roots: args, result, previous, $symbolicId.`,
    );
  }

  const pathTokens = dotParts.slice(1);
  for (const segment of pathTokens) {
    if (segment.length === 0 || !DOT_SEGMENT_PATTERN.test(segment)) {
      throw new ManifestError(
        "BW_TEMPLATE_SYNTAX_ERROR",
        `Invalid path segment "${segment}" in template expression "{{ ${expr} }}". Use "<root>:/pointer" for keys with special characters.`,
      );
    }
    if (FORBIDDEN_OBJECT_KEYS.has(segment)) {
      throw new ManifestError(
        "BW_TEMPLATE_SECURITY_ERROR",
        `Forbidden prototype-related segment "${segment}" in template expression "{{ ${expr} }}".`,
      );
    }
  }

  return {
    kind: "pointer",
    root: root as "args" | "result" | "previous",
    pointer: formatJsonPointer(pathTokens),
    raw: expr,
  };
}

/**
 * Tokenizes a template string into literal text and `{{ ... }}` expression segments.
 */
function parseTemplateString(input: string): readonly StringSegment[] {
  const segments: StringSegment[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const openIdx = input.indexOf("{{", cursor);
    const closeCheckIdx = input.indexOf("}}", cursor);

    if (closeCheckIdx !== -1 && (openIdx === -1 || closeCheckIdx < openIdx)) {
      throw new ManifestError(
        "BW_TEMPLATE_SYNTAX_ERROR",
        `Unmatched closing "}}" in template string "${input}".`,
      );
    }

    if (openIdx === -1) {
      segments.push({ kind: "literal", text: input.slice(cursor) });
      break;
    }

    if (openIdx > cursor) {
      segments.push({ kind: "literal", text: input.slice(cursor, openIdx) });
    }

    const closeIdx = input.indexOf("}}", openIdx + 2);
    if (closeIdx === -1) {
      throw new ManifestError(
        "BW_TEMPLATE_SYNTAX_ERROR",
        `Unclosed "{{" in template string "${input}".`,
      );
    }

    const rawExpr = input.slice(openIdx + 2, closeIdx);
    if (rawExpr.includes("{{")) {
      throw new ManifestError(
        "BW_TEMPLATE_SYNTAX_ERROR",
        `Nested "{{" is not allowed in template string "${input}".`,
      );
    }

    segments.push({ kind: "expr", expr: parseTemplateExpression(rawExpr) });
    cursor = closeIdx + 2;
  }

  return segments;
}

function exprRoot(expr: CompiledTemplateExpr): TemplateRoot {
  return expr.kind === "symbolicId" ? "$symbolicId" : expr.root;
}

/**
 * Validates any JSON-like template value recursively without executing it.
 * Checks syntax, prototype-key safety, and allowed expression roots.
 */
export function validateTemplate(
  template: unknown,
  allowedRoots: ReadonlySet<TemplateRoot>,
  basePath = "",
): readonly ManifestIssue[] {
  const issues: ManifestIssue[] = [];

  function walk(node: unknown, path: string): void {
    if (typeof node === "string") {
      try {
        const segments = parseTemplateString(node);
        for (const seg of segments) {
          if (seg.kind === "expr") {
            const root = exprRoot(seg.expr);
            if (!allowedRoots.has(root)) {
              issues.push({
                path: path || "/",
                message: `Template root "${root}" in "{{ ${seg.expr.raw} }}" is not allowed here. Allowed roots: ${[...allowedRoots].join(", ")}.`,
              });
            }
          }
        }
      } catch (err) {
        issues.push({
          path: path || "/",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (node === null || typeof node === "number" || typeof node === "boolean") {
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${path}/${i}`);
      }
      return;
    }

    if (typeof node === "object") {
      // Inspect all own enumerable keys (including explicit "__proto__" created via JSON.parse)
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          issues.push({
            path: `${path}/${key}`,
            message: `Forbidden prototype key "${key}" is not allowed in manifest templates.`,
          });
          continue;
        }
        walk((node as Record<string, unknown>)[key], `${path}/${key}`);
      }
      return;
    }

    issues.push({
      path: path || "/",
      message: `Unsupported non-JSON value of type "${typeof node}" in template.`,
    });
  }

  walk(template, basePath);
  return issues;
}

/**
 * Extracts all compiled template expressions from an arbitrary template structure.
 */
export function extractTemplateExpressions(template: unknown): readonly CompiledTemplateExpr[] {
  const found: CompiledTemplateExpr[] = [];

  function walk(node: unknown): void {
    if (typeof node === "string") {
      const segments = parseTemplateString(node);
      for (const seg of segments) {
        if (seg.kind === "expr") {
          found.push(seg.expr);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const key of Object.keys(node)) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
          throw new ManifestError(
            "BW_TEMPLATE_SECURITY_ERROR",
            `Forbidden prototype key "${key}" is not allowed in manifest templates.`,
          );
        }
        walk((node as Record<string, unknown>)[key]);
      }
    }
  }

  walk(template);
  return found;
}

function resolveExpression(
  expr: CompiledTemplateExpr,
  context: TemplateContext,
): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  if (expr.kind === "symbolicId") {
    if (context.symbolicId === undefined) {
      return { found: false };
    }
    return { found: true, value: context.symbolicId };
  }

  const rootDoc =
    expr.root === "args"
      ? context.args
      : expr.root === "result"
        ? context.result
        : context.previous;

  if (rootDoc === undefined) {
    return { found: false };
  }

  return getByJsonPointer(rootDoc, expr.pointer);
}

const OMIT_SENTINEL = Symbol("BW_OMIT");

function evaluateNode(
  node: unknown,
  context: TemplateContext,
  missingStrategy: MissingStrategy,
): unknown {
  if (typeof node === "string") {
    const segments = parseTemplateString(node);
    if (segments.length === 0) {
      return "";
    }

    // Single exact expression "{{ expr }}" preserves the resolved JSON type.
    if (segments.length === 1 && segments[0]?.kind === "expr") {
      const resolved = resolveExpression(segments[0].expr, context);
      if (!resolved.found) {
        if (missingStrategy === "omit") {
          return OMIT_SENTINEL;
        }
        if (missingStrategy === "null") {
          return null;
        }
        throw new ManifestError(
          "BW_TEMPLATE_MISSING_VALUE",
          `Missing template value for "{{ ${segments[0].expr.raw} }}".`,
        );
      }
      return sanitizeOutputValue(resolved.value);
    }

    // String interpolation: all expressions must resolve to primitives.
    let output = "";
    for (const seg of segments) {
      if (seg.kind === "literal") {
        output += seg.text;
        continue;
      }
      const resolved = resolveExpression(seg.expr, context);
      if (!resolved.found) {
        if (missingStrategy === "error") {
          throw new ManifestError(
            "BW_TEMPLATE_MISSING_VALUE",
            `Missing template value for "{{ ${seg.expr.raw} }}".`,
          );
        }
        if (missingStrategy === "null") {
          output += "null";
        }
        continue;
      }
      const val = resolved.value;
      if (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean") {
        throw new ManifestError(
          "BW_TEMPLATE_TYPE_ERROR",
          `Template interpolation "{{ ${seg.expr.raw} }}" requires a primitive (string, number, or boolean), received ${val === null ? "null" : typeof val}.`,
        );
      }
      output += String(val);
    }
    return output;
  }

  if (node === null || typeof node === "number" || typeof node === "boolean") {
    return node;
  }

  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const item of node) {
      const evaluated = evaluateNode(item, context, missingStrategy);
      if (evaluated !== OMIT_SENTINEL) {
        out.push(evaluated);
      }
    }
    return out;
  }

  if (isPlainObject(node)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new ManifestError(
          "BW_TEMPLATE_SECURITY_ERROR",
          `Forbidden prototype key "${key}" is not allowed in manifest templates.`,
        );
      }
      const evaluated = evaluateNode(node[key], context, missingStrategy);
      if (evaluated !== OMIT_SENTINEL) {
        Object.defineProperty(out, key, {
          value: evaluated,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }

  throw new ManifestError(
    "BW_TEMPLATE_TYPE_ERROR",
    `Unsupported value of type "${typeof node}" in manifest template.`,
  );
}

/**
 * Deep-clones resolved values while stripping/rejecting prototype-polluting own keys.
 */
function sanitizeOutputValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOutputValue(item));
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new ManifestError(
        "BW_TEMPLATE_SECURITY_ERROR",
        `Forbidden prototype key "${key}" encountered in template input data.`,
      );
    }
    Object.defineProperty(out, key, {
      value: sanitizeOutputValue((value as Record<string, unknown>)[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Evaluates a manifest template against a read-only context using RFC 6901 JSON Pointer lookups.
 */
export function evaluateTemplate<T = unknown>(
  template: unknown,
  context: TemplateContext,
  options?: EvaluateTemplateOptions,
): T {
  const missingStrategy = options?.missingStrategy ?? "error";
  const result = evaluateNode(template, context, missingStrategy);
  if (result === OMIT_SENTINEL) {
    return undefined as T;
  }
  return result as T;
}
