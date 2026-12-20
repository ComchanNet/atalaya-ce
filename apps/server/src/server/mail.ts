import { createMailer, type Mailer, type OutgoingEmail, type SendOutcome } from "@atalaya/mailer";
import { emailDeliveries } from "@atalaya/db";
import { env } from "@/env";
import { db } from "./db";
import { logger } from "./logger";

const globalForMail = globalThis as unknown as { atalayaMailer?: Mailer };

export function mailer(): Mailer {
  return (globalForMail.atalayaMailer ??= createMailer(env(), (entry, msg) =>
    logger.info({ email: entry }, msg),
  ));
}

type EmailKind = (typeof emailDeliveries.$inferInsert)["kind"];

/** Sends an email and records the delivery. Failures are recorded and rethrown. */
export async function deliver(kind: EmailKind, email: OutgoingEmail): Promise<SendOutcome["status"]> {
  try {
    const outcome = await mailer().send(email);
    await db().insert(emailDeliveries).values({
      kind,
      toEmail: email.to,
      status: outcome.status,
      postalMessageId: outcome.messageId,
      postalToken: outcome.token,
    });
    return outcome.status;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db().insert(emailDeliveries).values({ kind, toEmail: email.to, status: "failed", error: message });
    logger.error({ kind, err: message }, "email delivery failed");
    throw error;
  }
}
