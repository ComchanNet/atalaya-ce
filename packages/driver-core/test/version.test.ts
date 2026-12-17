import { describe, expect, it } from "vitest";
import { checkVersion, compareVersions, DriverRegistry, parseVersion } from "../src";

describe("firmware versions", () => {
  it("parses versions out of firmware strings", () => {
    expect(parseVersion("v1.9.1-6cd8bde (Build: 03-Oct-2025)")).toEqual([1, 9, 1]);
    expect(parseVersion("1.12")).toEqual([1, 12, 0]);
    expect(parseVersion("no version")).toBeNull();
  });

  it("compares numerically, not as text", () => {
    expect(compareVersions("1.10.0", "1.9.1")).toBeGreaterThan(0);
    expect(compareVersions("v1.9.1", "1.9.1")).toBe(0);
    expect(compareVersions("1.8.2", "1.9.1")).toBeLessThan(0);
  });

  it("refuses old firmware, warns about newer than known, and handles unknown", () => {
    const range = { min: "1.9.1", knownMax: "1.19.0", product: "repeater" };
    expect(checkVersion("v1.8.2", range)).toMatchObject({ ok: false, message: /too old.*v1\.9\.1/ });
    expect(checkVersion("v1.12.0", range)).toEqual({ ok: true, version: "1.12.0" });
    expect(checkVersion("v1.20.0", range)).toMatchObject({ ok: true, warning: /newer than v1\.19\.0/ });
    expect(checkVersion(undefined, range)).toMatchObject({ ok: false });
    expect(checkVersion(undefined, { ...range, allowUnknown: true })).toMatchObject({ ok: true });
  });
});

describe("driver registry", () => {
  it("returns registered drivers and refuses unknown ones", () => {
    const r = new DriverRegistry([["meshcore", { name: "mc" }]]);
    expect(r.get("meshcore").name).toBe("mc");
    expect(r.ids()).toEqual(["meshcore"]);
    expect(() => new DriverRegistry<object>().get("meshcore")).toThrow(/No driver/);
  });
});
