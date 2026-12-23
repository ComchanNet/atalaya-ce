export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** Postal tag, used for filtering in Postal's UI. */
  tag?: string;
  /** Extra headers, such as List-Unsubscribe. */
  headers?: Record<string, string>;
}

export interface SendOutcome {
  status: "sent" | "logged";
  messageId?: string;
  token?: string;
}

/** The provider refused the email. `permanent`: sending it again cannot succeed. */
export class MailError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = "MailError";
  }
}

/** Sends transactional email. Implementations: Postal (production) and log (development). */
export interface Mailer {
  readonly kind: "postal" | "log";
  send(email: OutgoingEmail): Promise<SendOutcome>;
}
