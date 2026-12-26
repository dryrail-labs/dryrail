import { ManifestError } from "./errors.js";

/**
 * Object keys that must never be traversed or emitted to guarantee prototype-pollution immunity.
 */
export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const ARRAY_INDEX_PATTERN = /^(0|[1-9][0-9]*)$/;
const ESCAPE_SEQUENCE_PATTERN = /~(?![01])/g;

function unescapeSegment(rawSegment: string): string {
  ESCAPE_SEQUENCE_PATTERN.lastIndex = 0;
  if (ESCAPE_SEQUENCE_PATTERN.test(rawSegment)) {
    throw new ManifestError(
      "BW_JSON_POINTER_INVALID",
      `Invalid RFC 6901 escape sequence in JSON Pointer segment: "${rawSegment}". Only "~0" and "~1" are permitted.`,
    );
  }
  return rawSegment.replace(/~([01])/g, (_match, code: string) => (code === "1" ? "/" : "~"));
}

/**
 * Validates whether a string is a syntactically valid RFC 6901 JSON Pointer
 * without forbidden prototype-chain property segments.
 */
export function isValidJsonPointer(pointer: string): boolean {
  if (pointer === "") {
    return true;
  }
  if (!pointer.startsWith("/")) {
    return false;
  }

  const rawSegments = pointer.slice(1).split("/");
  for (const raw of rawSegments) {
    ESCAPE_SEQUENCE_PATTERN.lastIndex = 0;
    if (ESCAPE_SEQUENCE_PATTERN.test(raw)) {
      return false;
    }
    const unescaped = raw.replace(/~([01])/g, (_m, code: string) => (code === "1" ? "/" : "~"));
    if (FORBIDDEN_OBJECT_KEYS.has(unescaped)) {
      return false;
    }
  }
  return true;
}

/**
 * Parses an RFC 6901 JSON Pointer into unescaped reference tokens.
 * Rejects malformed escapes and forbidden prototype keys (`__proto__`, `constructor`, `prototype`).
 */
export function parseJsonPointer(pointer: string): readonly string[] {
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new ManifestError(
      "BW_JSON_POINTER_INVALID",
      `Invalid JSON Pointer "${pointer}": non-empty pointers must start with "/".`,
    );
  }

  const rawSegments = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const raw of rawSegments) {
    const token = unescapeSegment(raw);
    if (FORBIDDEN_OBJECT_KEYS.has(token)) {
      throw new ManifestError(
        "BW_JSON_POINTER_INVALID",
        `Forbidden JSON Pointer segment "${token}" in "${pointer}".`,
      );
    }
    tokens.push(token);
  }
  return tokens;
}

/**
 * Formats an array of reference tokens into a canonical RFC 6901 JSON Pointer.
 */
export function formatJsonPointer(tokens: readonly string[]): string {
  if (tokens.length === 0) {
    return "";
  }
  const escaped = tokens.map((token) => {
    if (FORBIDDEN_OBJECT_KEYS.has(token)) {
      throw new ManifestError(
        "BW_JSON_POINTER_INVALID",
        `Forbidden JSON Pointer segment "${token}".`,
      );
    }
    return token.replace(/~/g, "~0").replace(/\//g, "~1");
  });
  return `/${escaped.join("/")}`;
}

export type JsonPointerLookupResult =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false };

/**
 * Resolves an RFC 6901 JSON Pointer against an arbitrary JSON-compatible value
 * using strictly own-property lookups (`Object.hasOwn`).
 */
export function getByJsonPointer(document: unknown, pointer: string): JsonPointerLookupResult {
  const tokens = parseJsonPointer(pointer);
  let current: unknown = document;

  for (const token of tokens) {
    if (current === null || typeof current !== "object") {
      return { found: false };
    }

    if (Array.isArray(current)) {
      if (!ARRAY_INDEX_PATTERN.test(token)) {
        return { found: false };
      }
      const index = Number(token);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
        return { found: false };
      }
      current = current[index];
      continue;
    }

    if (!Object.hasOwn(current, token)) {
      return { found: false };
    }
    current = (current as Record<string, unknown>)[token];
  }

  return { found: true, value: current };
}
