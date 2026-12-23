import Postal from "@atech/postal";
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

  it("tells an email Postal will never take from one to try again", async () => {
    const mailer = new PostalMailer({
      url: "https://postal.example.com",
      apiKey: "k",
      from: "a@example.com",
    });
    const send = vi.spyOn(Postal.SendMessage.prototype, "send");
    const email = { to: "a@example.com", subject: "s", text: "t", html: "h" };
    send.mockRejectedValueOnce({ code: "ValidationError", message: "The address is not valid" });
    await expect(mailer.send(email)).rejects.toMatchObject({ name: "MailError", permanent: true });
    send.mockRejectedValueOnce({ code: "InternalServerError", message: "Try later" });
    await expect(mailer.send(email)).rejects.toMatchObject({ name: "MailError", permanent: false });
    const offline = new Error("connect ECONNREFUSED");
    send.mockRejectedValueOnce(offline);
    await expect(mailer.send(email)).rejects.toBe(offline);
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
