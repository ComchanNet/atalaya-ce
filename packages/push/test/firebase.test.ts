import { describe, expect, it } from "vitest";
import { isServerError, LogPushSender, parseServiceAccount } from "../src";

describe("parseServiceAccount", () => {
  const sa = {
    project_id: "p",
    client_email: "push@p.iam.example",
    private_key: "-----BEGIN PRIVATE KEY-----\nx\n",
  };

  it("reads raw or base64 JSON", () => {
    expect(parseServiceAccount(JSON.stringify(sa))).toMatchObject({ client_email: sa.client_email });
    expect(parseServiceAccount(Buffer.from(JSON.stringify(sa)).toString("base64"))).toMatchObject({
      private_key: sa.private_key,
    });
  });

  it("refuses anything else without repeating it", () => {
    expect(() => parseServiceAccount("not-a-secret-at-all")).toThrow(/not valid JSON/);
    try {
      parseServiceAccount('{"private_key":"SECRET"}');
    } catch (e) {
      expect((e as Error).message).not.toContain("SECRET");
    }
  });
});

describe("LogPushSender", () => {
  it("reports every device as sent and logs no tokens", async () => {
    const lines: unknown[] = [];
    const s = new LogPushSender((entry) => lines.push(entry));
    const r = await s.send(["t1", "t2"], { title: "T", body: "B", link: "/", tag: "x", urgency: "normal" });
    expect(r.every((x) => x.ok)).toBe(true);
    expect(JSON.stringify(lines)).not.toContain("t1");
  });
});

describe("isServerError", () => {
  it("blames this server's setup, not the device, for credential and project errors", () => {
    expect(isServerError("app/invalid-credential")).toBe(true);
    expect(isServerError("messaging/third-party-auth-error")).toBe(true);
    expect(isServerError("messaging/registration-token-not-registered")).toBe(false);
    expect(isServerError("messaging/internal-error")).toBe(false);
  });
});
