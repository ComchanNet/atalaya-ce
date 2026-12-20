"use client";
import { forgetThisBrowserAction } from "@/app/(app)/settings/notifications/push-actions";
import { savePush, storedPush, unsubscribe } from "./push-client";

/**
 * Before signing out: stops push to this browser, so the next person to use it does not see
 * this user's notifications. Never blocks signing out.
 */
export async function forgetPushOnSignOut(): Promise<void> {
  const stored = storedPush();
  if (!stored) return;
  savePush(null);
  await Promise.allSettled([forgetThisBrowserAction(stored.token), unsubscribe(stored.config)]);
}
