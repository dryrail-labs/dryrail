import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  evaluateTemplate,
  extractTemplateExpressions,
  formatJsonPointer,
  ManifestError,
  parseTemplateExpression,
  validateTemplate,
} from "../src/index.js";

describe("safe template engine", () => {
  it("preserves exact JSON types for single-expression templates", () => {
    const template = {
      id: "{{ $symbolicId }}",
      amount: "{{ args.amount }}",
      capture: "{{ args.capture }}",
      meta: "{{ args.metadata }}",
      note: "Refund for {{ args.order_id }} ({{ args.amount }})",
    };

    const evaluated = evaluateTemplate(template, {
      symbolicId: "$ref:b_01:refund:1",
      args: {
        amount: 2500,
        capture: true,
        order_id: "ord_99",
        metadata: { reason: "damaged", tags: ["vip"] },
      },
    });

    expect(evaluated).toEqual({
      id: "$ref:b_01:refund:1",
      amount: 2500,
      capture: true,
      meta: { reason: "damaged", tags: ["vip"] },
      note: "Refund for ord_99 (2500)",
    });
  });

  it("supports explicit JSON Pointer syntax for keys containing dots or slashes", () => {
    const out = evaluateTemplate(
      { value: "{{ args:/billing.address/line~1one }}" },
      { args: { "billing.address": { "line/one": "Av. Siempreviva 742" } } },
    );
    expect(out).toEqual({ value: "Av. Siempreviva 742" });
  });

  it("supports missingStrategy modes: error, omit, null", () => {
    const tpl = { required: "{{ args.id }}", optional: "{{ args.note }}" };

    expect(() => evaluateTemplate(tpl, { args: { id: "1" } })).toThrowError(ManifestError);
    expect(evaluateTemplate(tpl, { args: { id: "1" } }, { missingStrategy: "omit" })).toEqual({
      required: "1",
    });
    expect(evaluateTemplate(tpl, { args: { id: "1" } }, { missingStrategy: "null" })).toEqual({
      required: "1",
      optional: null,
    });
  });

  it("rejects interpolating objects/arrays into string literals", () => {
    expect(() =>
      evaluateTemplate("Order: {{ args.order }}", { args: { order: { id: 1 } } }),
    ).toThrowError(ManifestError);
  });

  it("blocks __proto__, constructor, and prototype injections in expressions, keys, and input data", () => {
    const maliciousExprs = [
      "{{ args.__proto__.polluted }}",
      "{{ args.constructor.prototype }}",
      "{{ result.prototype }}",
      "{{ args:/__proto__/x }}",
      "{{ args:/a/constructor }}",
      "{{ previous.constructor }}",
    ];

    for (const expr of maliciousExprs) {
      const issues = validateTemplate({ x: expr }, new Set(["args", "result", "previous"]));
      expect(issues.length).toBeGreaterThan(0);
      expect(() => evaluateTemplate({ x: expr }, { args: {}, result: {}, previous: {} })).toThrow();
    }

    const pollutedTemplate = JSON.parse('{"__proto__": {"polluted": true}}') as unknown;
    const issues = validateTemplate(pollutedTemplate, new Set(["args"]));
    expect(issues.length).toBeGreaterThan(0);

    const pollutedArgs = JSON.parse('{"nested": {"__proto__": {"admin": true}}}') as unknown;
    expect(() =>
      evaluateTemplate({ copy: "{{ args.nested }}" }, { args: pollutedArgs }),
    ).toThrowError(ManifestError);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
  });

  it("fuzz-tests arbitrary dot/pointer templates with fast-check without prototype pollution or crashes", () => {
    const safeSegmentArb = fc
      .stringMatching(/^[A-Za-z0-9_$-]{1,12}$/)
      .filter((s) => s !== "__proto__" && s !== "constructor" && s !== "prototype");

    fc.assert(
      fc.property(
        fc.array(safeSegmentArb, { minLength: 1, maxLength: 4 }),
        fc.jsonValue(),
        (segments, leafValue) => {
          // Build nested object safely without prototype keys
          let nested: unknown = leafValue;
          for (let i = segments.length - 1; i >= 0; i--) {
            const seg = segments[i] as string;
            const box: Record<string, unknown> = {};
            Object.defineProperty(box, seg, {
              value: nested,
              enumerable: true,
              writable: true,
              configurable: true,
            });
            nested = box;
          }

          const dotExpr = `{{ args.${segments.join(".")} }}`;
          const ptrExpr = `{{ args:${formatJsonPointer(segments)} }}`;

          // Ensure leafValue itself does not contain forbidden prototype keys
          const hasForbidden = (v: unknown): boolean => {
            if (v === null || typeof v !== "object") return false;
            if (Array.isArray(v)) return v.some(hasForbidden);
            return Object.keys(v).some(
              (k) =>
                k === "__proto__" ||
                k === "constructor" ||
                k === "prototype" ||
                hasForbidden((v as Record<string, unknown>)[k]),
            );
          };

          if (hasForbidden(leafValue)) {
            expect(() => evaluateTemplate({ a: dotExpr }, { args: nested })).toThrow();
            return;
          }

          const outDot = evaluateTemplate<{ a: unknown }>({ a: dotExpr }, { args: nested });
          const outPtr = evaluateTemplate<{ a: unknown }>({ a: ptrExpr }, { args: nested });
          expect(outDot.a).toEqual(leafValue);
          expect(outPtr.a).toEqual(leafValue);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("fuzz-tests arbitrary JS-like injection strings and guarantees rejection", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("process.exit(1)"),
          fc.constant("args.a + args.b"),
          fc.constant("args['__proto__']"),
          fc.constant("(() => 42)()"),
          fc.constant("args.foo()"),
          fc.constant("globalThis.fetch"),
          fc.constant("args.__proto__"),
          fc.constant("result.constructor"),
          fc.string().map((s) => `${s}()${s}`),
          fc.string().map((s) => `args[${s}]`),
        ),
        (payload) => {
          expect(() => parseTemplateExpression(payload)).toThrowError(ManifestError);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("extracts compiled template expressions cleanly", () => {
    const exprs = extractTemplateExpressions({
      a: "{{ $symbolicId }}",
      b: ["prefix {{ args.id }}", { nested: "{{ result.data.id }}" }],
    });
    expect(exprs.map((e) => e.raw)).toEqual(["$symbolicId", "args.id", "result.data.id"]);
  });

  it("handles missingStrategy omit/null, arrays, and invalid template nodes deterministically", () => {
    expect(
      evaluateTemplate("{{ args.missing }}", { args: {} }, { missingStrategy: "omit" }),
    ).toBeUndefined();
    expect(
      evaluateTemplate("{{ args.missing }}", { args: {} }, { missingStrategy: "null" }),
    ).toBeNull();
    expect(
      evaluateTemplate(
        ["keep", "{{ args.missing }}", "prefix-{{ args.missing }}"],
        { args: {} },
        { missingStrategy: "omit" },
      ),
    ).toEqual(["keep", "prefix-"]);
    expect(
      evaluateTemplate("prefix-{{ args.missing }}", { args: {} }, { missingStrategy: "null" }),
    ).toBe("prefix-null");
    expect(() => evaluateTemplate("prefix-{{ args.missing }}", { args: {} })).toThrowError(
      ManifestError,
    );
    expect(() =>
      evaluateTemplate("id={{ args.obj }}", { args: { obj: { nested: 1 } } }),
    ).toThrowError(ManifestError);
    expect(() => evaluateTemplate(JSON.parse('{"__proto__":{"x":1}}'), { args: {} })).toThrowError(
      ManifestError,
    );
    expect(() => evaluateTemplate(undefined, { args: {} })).toThrowError(ManifestError);
  });
});
