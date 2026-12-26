import { ManifestError } from "./errors.js";

interface Line {
  readonly lineNumber: number;
  readonly indent: number;
  readonly text: string;
}

function stripComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(raw[i - 1] ?? "")) {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function splitTopLevel(inner: string, sep: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depthCurly = 0;
  let depthSquare = 0;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "{") depthCurly++;
      else if (ch === "}") depthCurly--;
      else if (ch === "[") depthSquare++;
      else if (ch === "]") depthSquare--;
      else if (ch === sep && depthCurly === 0 && depthSquare === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function findUnquotedColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depthCurly = 0;
  let depthSquare = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === "{") depthCurly++;
      else if (ch === "}") depthCurly--;
      else if (ch === "[") depthSquare++;
      else if (ch === "]") depthSquare--;
      else if (ch === ":" && depthCurly === 0 && depthSquare === 0) {
        const next = text[i + 1];
        if (next === undefined || /\s/.test(next)) {
          return i;
        }
      }
    }
  }
  return -1;
}

function unquoteKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  return trimmed;
}

function parseScalarOrFlow(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed === "null" || trimmed === "~") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed) as string;
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitTopLevel(inner, ",").map((item) => parseScalarOrFlow(item));
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return {};
    const out: Record<string, unknown> = {};
    for (const pair of splitTopLevel(inner, ",")) {
      const idx = findUnquotedColon(pair);
      if (idx === -1) {
        throw new ManifestError("BW_MANIFEST_INVALID", `Invalid flow mapping entry: "${pair}".`);
      }
      const key = unquoteKey(pair.slice(0, idx));
      out[key] = parseScalarOrFlow(pair.slice(idx + 1));
    }
    return out;
  }
  return trimmed;
}

function preprocessLines(rawText: string): Line[] {
  const lines: Line[] = [];
  const rawLines = rawText.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i] ?? "";
    const stripped = stripComment(raw);
    const trimmed = stripped.trim();
    if (trimmed.length === 0 || trimmed === "---" || trimmed === "...") {
      continue;
    }
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ lineNumber: i + 1, indent, text: stripped.trimStart() });
  }
  return lines;
}

function parseBlockScalar(
  lines: readonly Line[],
  startIdx: number,
  parentIndent: number,
  style: "|" | ">",
): { value: string; nextIdx: number } {
  const collected: string[] = [];
  let idx = startIdx;
  let blockIndent: number | undefined;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line === undefined || line.indent <= parentIndent) {
      break;
    }
    if (blockIndent === undefined) {
      blockIndent = line.indent;
    }
    const prefixSpaces = Math.max(0, line.indent - blockIndent);
    collected.push(`${" ".repeat(prefixSpaces)}${line.text}`);
    idx++;
  }
  return {
    value: style === ">" ? collected.join(" ") : collected.join("\n"),
    nextIdx: idx,
  };
}

function parseNode(
  lines: readonly Line[],
  startIdx: number,
  minIndent: number,
): { value: unknown; nextIdx: number } {
  const first = lines[startIdx];
  if (first === undefined || first.indent < minIndent) {
    return { value: null, nextIdx: startIdx };
  }
  if (first.text === "-" || first.text.startsWith("- ")) {
    return parseSequence(lines, startIdx, first.indent);
  }
  if (findUnquotedColon(first.text) !== -1) {
    return parseMapping(lines, startIdx, first.indent);
  }
  return { value: parseScalarOrFlow(first.text), nextIdx: startIdx + 1 };
}

function parseSequence(
  lines: readonly Line[],
  startIdx: number,
  seqIndent: number,
): { value: unknown[]; nextIdx: number } {
  const items: unknown[] = [];
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line === undefined || line.indent < seqIndent) break;
    if (line.indent > seqIndent || (line.text !== "-" && !line.text.startsWith("- "))) break;

    const rest = line.text.slice(1).trimStart();
    if (rest.length === 0) {
      const child = parseNode(lines, idx + 1, seqIndent + 1);
      items.push(child.value);
      idx = child.nextIdx;
      continue;
    }

    if (findUnquotedColon(rest) !== -1) {
      const syntheticLine: Line = {
        lineNumber: line.lineNumber,
        indent: line.indent + 2,
        text: rest,
      };
      const syntheticLines = [syntheticLine, ...lines.slice(idx + 1)];
      const parsedMap = parseMapping(syntheticLines, 0, syntheticLine.indent);
      items.push(parsedMap.value);
      idx = idx + parsedMap.nextIdx;
      continue;
    }

    items.push(parseScalarOrFlow(rest));
    idx++;
  }
  return { value: items, nextIdx: idx };
}

function parseMapping(
  lines: readonly Line[],
  startIdx: number,
  mapIndent: number,
): { value: Record<string, unknown>; nextIdx: number } {
  const out: Record<string, unknown> = {};
  let idx = startIdx;
  while (idx < lines.length) {
    const line = lines[idx];
    if (line === undefined || line.indent < mapIndent) break;
    if (line.indent > mapIndent) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        `Unexpected YAML indentation on line ${String(line.lineNumber)}.`,
      );
    }
    if (line.text === "-" || line.text.startsWith("- ")) break;

    const colonIdx = findUnquotedColon(line.text);
    if (colonIdx === -1) {
      throw new ManifestError(
        "BW_MANIFEST_INVALID",
        `Expected key: value pair on YAML line ${String(line.lineNumber)}.`,
      );
    }

    const key = unquoteKey(line.text.slice(0, colonIdx));
    const rest = line.text.slice(colonIdx + 1).trimStart();

    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const style = rest.startsWith(">") ? ">" : "|";
      const block = parseBlockScalar(lines, idx + 1, mapIndent, style);
      out[key] = block.value;
      idx = block.nextIdx;
      continue;
    }

    if (rest.length === 0) {
      const next = lines[idx + 1];
      if (next === undefined || next.indent <= mapIndent) {
        if (
          next !== undefined &&
          next.indent === mapIndent &&
          (next.text === "-" || next.text.startsWith("- "))
        ) {
          const childSeq = parseSequence(lines, idx + 1, mapIndent);
          out[key] = childSeq.value;
          idx = childSeq.nextIdx;
        } else {
          out[key] = null;
          idx++;
        }
      } else {
        const child = parseNode(lines, idx + 1, mapIndent + 1);
        out[key] = child.value;
        idx = child.nextIdx;
      }
      continue;
    }

    out[key] = parseScalarOrFlow(rest);
    idx++;
  }
  return { value: out, nextIdx: idx };
}

/**
 * Parses a JSON or YAML specification text (used for OpenAPI 3.x / Swagger 2.0 specs)
 * without requiring external runtime dependencies.
 */
export function parseJsonOrYaml(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    throw new ManifestError("BW_MANIFEST_INVALID", "Input document is empty.");
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as unknown;
  }
  const lines = preprocessLines(rawText);
  if (lines.length === 0) {
    return {};
  }
  return parseNode(lines, 0, 0).value;
}
