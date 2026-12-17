export * from "./types";
export * from "./postal";
export * from "./log";
export * from "./templates";

import { LogMailer, type LogFn } from "./log";
import { PostalMailer } from "./postal";
import type { Mailer } from "./types";

/** Postal when POSTAL_URL and POSTAL_API_KEY are set, otherwise the log mailer. */
export function createMailer(
  env: { POSTAL_URL?: string; POSTAL_API_KEY?: string; MAIL_FROM?: string },
  log: LogFn,
): Mailer {
  if (env.POSTAL_URL && env.POSTAL_API_KEY) {
    if (!env.MAIL_FROM) throw new Error("MAIL_FROM is required when Postal is configured");
    return new PostalMailer({ url: env.POSTAL_URL, apiKey: env.POSTAL_API_KEY, from: env.MAIL_FROM });
  }
  return new LogMailer(log);
}
