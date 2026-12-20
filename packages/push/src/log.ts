import type { PushMessage, PushResult, PushSender } from "./types";

export type LogFn = (entry: { devices: number; title: string; link: string }, msg: string) => void;

/** Development sender: writes the notification to the log instead of sending it. */
export class LogPushSender implements PushSender {
  readonly kind = "log";
  constructor(private readonly log: LogFn) {}

  async send(tokens: string[], message: PushMessage): Promise<PushResult[]> {
    this.log(
      { devices: tokens.length, title: message.title, link: message.link },
      "push not sent (log sender)",
    );
    return tokens.map((token) => ({ token, ok: true }));
  }
}
