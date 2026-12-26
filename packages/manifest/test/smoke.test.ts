import { describe, expect, it } from "vitest";
import { PACKAGE_INFO } from "../src/index.js";

describe("@dryrail/manifest smoke", () => {
  it("exports valid package metadata", () => {
    expect(PACKAGE_INFO.name).toBe("@dryrail/manifest");
    expect(PACKAGE_INFO.version).toBe("0.3.0");
  });
});
