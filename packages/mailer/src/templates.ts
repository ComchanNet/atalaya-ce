import type { OutgoingEmail } from "./types";

const escape = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function layout(title: string, paragraphs: string[], action: { label: string; url: string }): string {
  const body = paragraphs.map((p) => `<p style="margin:0 0 16px">${escape(p)}</p>`).join("");
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:system-ui,sans-serif;color:#18181b">
<table role="presentation" width="100%" style="max-width:520px;margin:0 auto;background:#fff;border-radius:8px;padding:32px">
<tr><td><h1 style="font-size:20px;margin:0 0 16px">${escape(title)}</h1>${body}
<p style="margin:24px 0"><a href="${escape(action.url)}" style="background:#18181b;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">${escape(action.label)}</a></p>
<p style="margin:0;font-size:12px;color:#71717a">If the button does not work, open this link: ${escape(action.url)}</p>
</td></tr></table></body></html>`;
}

export function accountSetupEmail(input: {
  to: string;
  name: string;
  username: string;
  url: string;
  invitedBy: string;
}): OutgoingEmail {
  const lines = [
    `Hi ${input.name},`,
    `${input.invitedBy} created an Atalaya account for you. Your username is ${input.username}.`,
    "Choose a password to finish setting it up. The link expires in 72 hours.",
  ];
  return {
    to: input.to,
    subject: "Your Atalaya account",
    tag: "account_setup",
    text: `${lines.join("\n\n")}\n\n${input.url}\n`,
    html: layout("Your Atalaya account", lines, { label: "Choose a password", url: input.url }),
  };
}

export function passwordResetEmail(input: { to: string; name: string; url: string }): OutgoingEmail {
  const lines = [
    `Hi ${input.name},`,
    "A password reset was requested for your Atalaya account. The link expires in one hour.",
    "If you did not ask for this, you can ignore this email.",
  ];
  return {
    to: input.to,
    subject: "Reset your Atalaya password",
    tag: "password_reset",
    text: `${lines.join("\n\n")}\n\n${input.url}\n`,
    html: layout("Reset your password", lines, { label: "Reset password", url: input.url }),
  };
}

export function shareNoticeEmail(input: {
  to: string;
  name: string;
  sharedBy: string;
  resourceKind: "property" | "repeater";
  resourceName: string;
  role: "admin" | "editor" | "viewer";
  url: string;
}): OutgoingEmail {
  const what =
    input.resourceKind === "property"
      ? `the property ${input.resourceName}`
      : `the repeater ${input.resourceName}`;
  const can = {
    admin: "You can change every setting, reboot, use the CLI and share it with others.",
    editor: "You can view telemetry and change settings that cannot strand a repeater.",
    viewer: "You can view its telemetry and status.",
  }[input.role];
  const role = { admin: "an Admin", editor: "an Editor", viewer: "a Viewer" }[input.role];
  const lines = [`Hi ${input.name},`, `${input.sharedBy} added you to ${what} as ${role}.`, can];
  return {
    to: input.to,
    subject: `${input.sharedBy} shared ${input.resourceName} with you`,
    tag: "share_notice",
    text: `${lines.join("\n\n")}\n\n${input.url}\n`,
    html: layout(`${input.resourceName} was shared with you`, lines, {
      label: "Open in Atalaya",
      url: input.url,
    }),
  };
}
