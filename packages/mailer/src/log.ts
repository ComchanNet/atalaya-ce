import type { Mailer, OutgoingEmail, SendOutcome } from "./types";

export type LogFn = (entry: { to: string; subject: string; text: string }, msg: string) => void;

/** Development mailer: writes the message to the log instead of sending it. */
export class LogMailer implements Mailer {
  readonly kind = "log";
  constructor(private readonly log: LogFn) {}

  async send(email: OutgoingEmail): Promise<SendOutcome> {
    this.log({ to: email.to, subject: email.subject, text: email.text }, "email not sent (log mailer)");
    return { status: "logged" };
  }
}
