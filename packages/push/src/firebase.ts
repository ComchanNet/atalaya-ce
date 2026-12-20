import { cert, initializeApp, type App } from "firebase-admin/app";
import { getMessaging, type Messaging } from "firebase-admin/messaging";
import type { PushMessage, PushResult, PushSender } from "./types";

/** Error codes that mean the token is gone for good. Anything else may work on a later try. */
const DEAD = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  // Our payload is fixed and small, so an invalid argument is the token itself.
  "messaging/invalid-argument",
]);

/**
 * Error codes that mean this server is set up wrongly (credentials, project, Web Push key), not
 * that the device is. Firebase reports them per token; they fail the whole send instead, so a
 * misconfigured server never counts against people's devices.
 */
export function isServerError(code: string): boolean {
  return (
    code.startsWith("app/") ||
    code === "messaging/authentication-error" ||
    code === "messaging/third-party-auth-error"
  );
}

/** Thrown when Firebase refuses a send because of this server's setup. */
export class PushServerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "PushServerError";
  }
}

/** FCM accepts at most 500 tokens in one multicast. */
const BATCH = 500;

/** How long FCM keeps trying to deliver: an alert older than this is stale (the email still has it). */
const TTL_SECONDS = 3600;

export interface FirebaseServiceAccount {
  project_id?: string;
  client_email: string;
  private_key: string;
}

export class FirebasePushSender implements PushSender {
  readonly kind = "firebase";
  readonly #messaging: Messaging;

  constructor(opts: { serviceAccount: FirebaseServiceAccount; projectId: string; appName?: string }) {
    const app: App = initializeApp(
      {
        credential: cert({
          projectId: opts.projectId,
          clientEmail: opts.serviceAccount.client_email,
          privateKey: opts.serviceAccount.private_key,
        }),
        projectId: opts.projectId,
      },
      opts.appName ?? "atalaya-push",
    );
    this.#messaging = getMessaging(app);
  }

  async send(tokens: string[], message: PushMessage): Promise<PushResult[]> {
    const out: PushResult[] = [];
    for (let i = 0; i < tokens.length; i += BATCH) {
      const batch = tokens.slice(i, i + BATCH);
      const res = await this.#messaging.sendEachForMulticast({
        tokens: batch,
        data: { title: message.title, body: message.body, link: message.link, tag: message.tag },
        webpush: { headers: { Urgency: message.urgency, TTL: String(TTL_SECONDS) } },
      });
      const server = res.responses.find((r) => r.error && isServerError(r.error.code));
      if (server?.error) throw new PushServerError(server.error.code, server.error.message);
      res.responses.forEach((r, j) => {
        const token = batch[j]!;
        if (r.success) out.push({ token, ok: true });
        else {
          const code = r.error?.code ?? "unknown";
          out.push({
            token,
            ok: false,
            dead: DEAD.has(code),
            error: `${code}: ${r.error?.message ?? ""}`.trim(),
          });
        }
      });
    }
    return out;
  }
}

/**
 * Reads a service account from its JSON, given raw or base64-encoded. Throws without echoing the
 * value, which is a secret.
 */
export function parseServiceAccount(value: string): FirebaseServiceAccount {
  const text = value.trim().startsWith("{") ? value : Buffer.from(value, "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("The Firebase service account is not valid JSON (raw or base64)");
  }
  const sa = parsed as Partial<FirebaseServiceAccount>;
  if (typeof sa.client_email !== "string" || typeof sa.private_key !== "string")
    throw new Error("The Firebase service account has no client_email or private_key");
  return sa as FirebaseServiceAccount;
}
