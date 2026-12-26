import { describe, expect, it } from "vitest";
import { PACKAGE_INFO } from "../src/index.js";

describe("@dryrail/sdk smoke", () => {
  it("exports valid package metadata", () => {
    expect(PACKAGE_INFO.name).toBe("@dryrail/sdk");
    expect(PACKAGE_INFO.version).toBe("0.3.0");
  });
});
