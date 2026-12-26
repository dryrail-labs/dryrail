import { describe, expect, it } from "vitest";
import { canonicalJson, FaultInjector, hashArgs } from "../src/index.js";

describe("@branchwire/fixture-shared", () => {
  it("produces canonical JSON hashes independent of object key order", () => {
    expect(canonicalJson({ b: 2, a: { y: 1, x: 0 } })).toBe('{"a":{"x":0,"y":1},"b":2}');
    expect(hashArgs({ a: 1, b: 2 })).toBe(hashArgs({ b: 2, a: 1 }));
  });

  it("evaluates failOnNthCall fault rules deterministically", () => {
    const fi = new FaultInjector();
    fi.setRule({ mode: "card_declined", tool: "create_charge", failOnNthCall: 2 });
    const headers = new Headers();

    expect(fi.evaluate("get_order", headers)).toBeNull();
    expect(fi.evaluate("create_charge", headers)).toBeNull();
    expect(fi.evaluate("create_charge", headers)?.mode).toBe("card_declined");
  });
});
