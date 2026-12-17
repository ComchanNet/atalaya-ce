import { describe, expect, it, vi } from "vitest";
import { accountSetupEmail, createMailer, LogMailer, PostalMailer } from "../src";

describe("mailer", () => {
  it("falls back to the log mailer without Postal settings", async () => {
    const log = vi.fn();
    const mailer = createMailer({}, log);
    expect(mailer.kind).toBe("log");
    expect(await mailer.send({ to: "a@example.com", subject: "s", text: "t", html: "h" })).toEqual({
      status: "logged",
    });
    expect(log).toHaveBeenCalledOnce();
  });

  it("uses Postal when configured and requires a sender", () => {
    expect(() =>
      createMailer({ POSTAL_URL: "https://postal.example.com", POSTAL_API_KEY: "k" }, vi.fn()),
    ).toThrow(/MAIL_FROM/);
    const m = createMailer(
      { POSTAL_URL: "https://postal.example.com", POSTAL_API_KEY: "k", MAIL_FROM: "a@example.com" },
      vi.fn(),
    );
    expect(m).toBeInstanceOf(PostalMailer);
    expect(() => new PostalMailer({ url: "http://postal.example.com", apiKey: "k", from: "x" })).toThrow(
      /https/,
    );
  });

  it("escapes user-supplied text in HTML", () => {
    const email = accountSetupEmail({
      to: "a@example.com",
      name: "<b>x</b>",
      username: "u",
      url: "https://h/x?a=1&b=2",
      invitedBy: "admin",
    });
    expect(email.html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(email.html).toContain("a=1&amp;b=2");
    expect(email.text).toContain("https://h/x?a=1&b=2");
    expect(new LogMailer(vi.fn()).kind).toBe("log");
  });
});
