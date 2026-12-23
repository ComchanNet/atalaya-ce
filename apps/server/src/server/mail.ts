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

/**
 * Sends an email and records the delivery. A failure to send is recorded and rethrown. Once the
 * provider has the email, nothing here throws: a caller that tries again would send it twice.
 */
export async function deliver(kind: EmailKind, email: OutgoingEmail): Promise<SendOutcome["status"]> {
  const record = (row: Omit<typeof emailDeliveries.$inferInsert, "kind" | "toEmail">) =>
    db()
      .insert(emailDeliveries)
      .values({ kind, toEmail: email.to, ...row })
      .catch((err: Error) =>
        logger.error({ kind, status: row.status, err: err.message }, "could not record an email delivery"),
      );
  let outcome: SendOutcome;
  try {
    outcome = await mailer().send(email);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await record({ status: "failed", error: message });
    logger.error({ kind, err: message }, "email delivery failed");
    throw error;
  }
  await record({ status: outcome.status, postalMessageId: outcome.messageId, postalToken: outcome.token });
  return outcome.status;
}
