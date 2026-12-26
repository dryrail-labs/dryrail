import { describe, expect, it } from "vitest";
import {
  formatJsonPointer,
  getByJsonPointer,
  isValidJsonPointer,
  ManifestError,
  parseJsonPointer,
} from "../src/index.js";

describe("json-pointer (RFC 6901)", () => {
  it("parses and resolves standard RFC 6901 vectors", () => {
    const doc = {
      foo: ["bar", "baz"],
      "": 0,
      "a/b": 1,
      "c%d": 2,
      "e^f": 3,
      "g|h": 4,
      "i\\j": 5,
      'k"l': 6,
      " ": 7,
      "m~n": 8,
      "~1": 9,
    };

    expect(getByJsonPointer(doc, "")).toEqual({ found: true, value: doc });
    expect(getByJsonPointer(doc, "/foo")).toEqual({ found: true, value: ["bar", "baz"] });
    expect(getByJsonPointer(doc, "/foo/0")).toEqual({ found: true, value: "bar" });
    expect(getByJsonPointer(doc, "/")).toEqual({ found: true, value: 0 });
    expect(getByJsonPointer(doc, "/a~1b")).toEqual({ found: true, value: 1 });
    expect(getByJsonPointer(doc, "/c%d")).toEqual({ found: true, value: 2 });
    expect(getByJsonPointer(doc, "/e^f")).toEqual({ found: true, value: 3 });
    expect(getByJsonPointer(doc, "/g|h")).toEqual({ found: true, value: 4 });
    expect(getByJsonPointer(doc, "/i\\j")).toEqual({ found: true, value: 5 });
    expect(getByJsonPointer(doc, '/k"l')).toEqual({ found: true, value: 6 });
    expect(getByJsonPointer(doc, "/ ")).toEqual({ found: true, value: 7 });
    expect(getByJsonPointer(doc, "/m~0n")).toEqual({ found: true, value: 8 });
    // RFC 6901 escape precedence: ~01 -> ~1 (NOT /)
    expect(getByJsonPointer(doc, "/~01")).toEqual({ found: true, value: 9 });
  });

  it("formats tokens back to RFC 6901 pointers", () => {
    expect(formatJsonPointer([])).toBe("");
    expect(formatJsonPointer(["a/b", "m~n", "~1"])).toBe("/a~1b/m~0n/~01");
  });

  it("returns found: false for missing keys, out-of-bounds arrays, or leading-zero indices", () => {
    const doc = { items: ["only"] };
    expect(getByJsonPointer(doc, "/missing")).toEqual({ found: false });
    expect(getByJsonPointer(doc, "/items/1")).toEqual({ found: false });
    expect(getByJsonPointer(doc, "/items/01")).toEqual({ found: false });
    expect(getByJsonPointer(doc, "/items/-")).toEqual({ found: false });
    expect(getByJsonPointer(doc, "/items/foo")).toEqual({ found: false });
  });

  it("rejects malformed pointers and invalid ~ escapes", () => {
    expect(isValidJsonPointer("foo")).toBe(false);
    expect(isValidJsonPointer("/~2")).toBe(false);
    expect(isValidJsonPointer("/foo~")).toBe(false);
    expect(() => parseJsonPointer("foo")).toThrowError(ManifestError);
    expect(() => parseJsonPointer("/a~2b")).toThrowError(ManifestError);
  });

  it("blocks prototype-chain segments and inherited Object.prototype properties", () => {
    expect(isValidJsonPointer("/__proto__")).toBe(false);
    expect(isValidJsonPointer("/a/constructor")).toBe(false);
    expect(isValidJsonPointer("/a/prototype")).toBe(false);
    expect(() => parseJsonPointer("/__proto__/polluted")).toThrowError(ManifestError);
    expect(() => formatJsonPointer(["constructor"])).toThrowError(ManifestError);

    // Inherited properties like toString must not resolve as found
    expect(getByJsonPointer({ a: 1 }, "/toString")).toEqual({ found: false });
    expect(getByJsonPointer({ a: 1 }, "/valueOf")).toEqual({ found: false });
  });
});
