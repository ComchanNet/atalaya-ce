import { describe, expect, it } from "vitest";
import { seal, sealKeyFrom, unseal } from "@/server/secrets";

describe("password relay sealing", () => {
  const key = sealKeyFrom("a-long-enough-test-secret-for-the-auth-library");

  it("round-trips for the command it was sealed for, and hides the plaintext", () => {
    const sealed = seal(key, "hunter2", "cmd-1");
    expect(sealed).not.toContain("hunter2");
    expect(Buffer.from(sealed, "base64url").toString()).not.toContain("hunter2");
    expect(unseal(key, sealed, "cmd-1")).toBe("hunter2");
    expect(seal(key, "hunter2", "cmd-1")).not.toBe(sealed);
  });

  it("refuses another command, another key, or a tampered message", () => {
    const sealed = seal(key, "hunter2", "cmd-1");
    expect(() => unseal(key, sealed, "cmd-2")).toThrow();
    expect(() =>
      unseal(sealKeyFrom("another-long-enough-secret-value-for-tests"), sealed, "cmd-1"),
    ).toThrow();
    const raw = Buffer.from(sealed, "base64url");
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    expect(() => unseal(key, raw.toString("base64url"), "cmd-1")).toThrow();
  });
});
