import { describe, expect, it } from "vitest";
import { enabledStrategies, publicStrategies } from "@/server/auth/strategies";
import { safeNextPath } from "@/lib/utils";

describe("auth strategies", () => {
  it("enables the password strategy by default", () => {
    expect(enabledStrategies("password").map((s) => s.id)).toEqual(["password"]);
    expect(publicStrategies(" password , password ")).toEqual([
      { id: "password", label: "Username and password", kind: "credentials" },
    ]);
  });

  it("fails fast on unknown or empty settings", () => {
    expect(() => enabledStrategies("password,github")).toThrow(/Unknown auth strategy "github"/);
    expect(() => enabledStrategies(" , ")).toThrow(/at least one/);
  });
});

describe("safeNextPath", () => {
  it.each([
    ["/admin/users", "/admin/users"],
    ["/x?y=1", "/x?y=1"],
    ["//evil.example", "/"],
    ["/\\evil.example", "/"],
    ["https://evil.example", "/"],
    [undefined, "/"],
  ])("%s -> %s", (input, expected) => expect(safeNextPath(input)).toBe(expected));
});
