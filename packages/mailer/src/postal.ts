// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- ambient types for the untyped Postal client
/// <reference path="./postal.d.ts" />
import Postal from "@atech/postal";
import { MailError, type Mailer, type OutgoingEmail, type SendOutcome } from "./types";

/**
 * Postal's answers about the message itself. The rest (a wrong key, a suspended server, a failure on
 * its side) can be put right while the email waits.
 */
const PERMANENT = new Set([
  "ValidationError",
  "NoRecipients",
  "NoContent",
  "TooManyToAddresses",
  "FromAddressMissing",
  "UnauthenticatedFromAddress",
]);

export interface PostalMailerOptions {
  /** Postal's base URL, e.g. https://postal.example.com. The client always uses HTTPS. */
  url: string;
  apiKey: string;
  from: string;
}

export class PostalMailer implements Mailer {
  readonly kind = "postal";
  readonly #client: InstanceType<typeof Postal.Client>;
  readonly #from: string;

  constructor({ url, apiKey, from }: PostalMailerOptions) {
    const parsed = new URL(url.includes("://") ? url : `https://${url}`);
    if (parsed.protocol !== "https:") throw new Error("POSTAL_URL must use https");
    this.#client = new Postal.Client(parsed.host, apiKey);
    this.#from = from;
  }

  async send(email: OutgoingEmail): Promise<SendOutcome> {
    const message = new Postal.SendMessage(this.#client);
    message.to(email.to);
    message.from(this.#from);
    message.subject(email.subject);
    message.plainBody(email.text);
    message.htmlBody(email.html);
    if (email.tag) message.tag(email.tag);
    for (const [key, value] of Object.entries(email.headers ?? {})) message.header(key, value);
    let result;
    try {
      result = await message.send();
    } catch (error) {
      // Postal rejects with its error payload ({ code, message }) rather than an Error.
      if (error instanceof Error) throw error;
      const detail = error as { code?: string; message?: string };
      throw new MailError(
        `Postal rejected the message: ${detail.code ?? "unknown"} ${detail.message ?? ""}`.trim(),
        PERMANENT.has(detail.code ?? ""),
      );
    }
    const sent = result.recipients()[email.to.toLowerCase()];
    return { status: "sent", messageId: sent ? String(sent.id()) : undefined, token: sent?.token() };
  }
}
