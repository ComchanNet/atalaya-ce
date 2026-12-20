export * from "./types";
export * from "./firebase";
export * from "./log";

import { FirebasePushSender, parseServiceAccount } from "./firebase";
import { LogPushSender, type LogFn } from "./log";
import type { PushSender } from "./types";

/** Firebase when a service account is given, otherwise the log sender. */
export function createPushSender(
  firebase: { serviceAccount: string; projectId: string } | null,
  log: LogFn,
): PushSender {
  if (!firebase) return new LogPushSender(log);
  return new FirebasePushSender({
    serviceAccount: parseServiceAccount(firebase.serviceAccount),
    projectId: firebase.projectId,
  });
}
