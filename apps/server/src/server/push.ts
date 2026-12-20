// Push notifications through Firebase Cloud Messaging (docs/notifications-plan.md §4.4). Push is
// optional: with no Firebase settings the UI hides it and nothing is sent.
import { readFileSync } from "node:fs";
import { createPushSender, type PushSender } from "@atalaya/push";
import { env, type Env } from "@/env";
import { logger } from "./logger";

import type { PushWebConfig } from "@/lib/push-client";

export type { PushWebConfig } from "@/lib/push-client";

export function pushWebConfig(e: Env = env()): PushWebConfig | null {
  const has = e.FIREBASE_SERVICE_ACCOUNT || e.FIREBASE_SERVICE_ACCOUNT_FILE;
  if (
    !has ||
    !e.FIREBASE_PROJECT_ID ||
    !e.FIREBASE_WEB_API_KEY ||
    !e.FIREBASE_MESSAGING_SENDER_ID ||
    !e.FIREBASE_APP_ID ||
    !e.FIREBASE_VAPID_KEY
  )
    return null;
  return {
    apiKey: e.FIREBASE_WEB_API_KEY,
    projectId: e.FIREBASE_PROJECT_ID,
    messagingSenderId: e.FIREBASE_MESSAGING_SENDER_ID,
    appId: e.FIREBASE_APP_ID,
    vapidKey: e.FIREBASE_VAPID_KEY,
  };
}

export const pushEnabled = () => pushWebConfig() !== null;

const globalForPush = globalThis as unknown as { atalayaPush?: PushSender };

/** Firebase when configured, otherwise the log sender. */
export function pushSender(): PushSender {
  if (globalForPush.atalayaPush) return globalForPush.atalayaPush;
  const e = env();
  const serviceAccount =
    e.FIREBASE_SERVICE_ACCOUNT ??
    (e.FIREBASE_SERVICE_ACCOUNT_FILE ? readFileSync(e.FIREBASE_SERVICE_ACCOUNT_FILE, "utf8") : undefined);
  return (globalForPush.atalayaPush = createPushSender(
    pushWebConfig(e) && serviceAccount ? { serviceAccount, projectId: e.FIREBASE_PROJECT_ID! } : null,
    (entry, msg) => logger.info({ push: entry }, msg),
  ));
}
