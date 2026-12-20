"use client";
import { useEffect } from "react";
import { registerPushDeviceAction } from "@/app/(app)/settings/notifications/push-actions";
import {
  REFRESH_MS,
  savePush,
  showWhileOpen,
  storedPush,
  subscribe,
  type PushWebConfig,
} from "@/lib/push-client";

/**
 * Keeps this browser's push subscription alive while the app is open: shows notifications that
 * arrive while a page is in front, and refreshes the token about weekly (a changed token keeps
 * its device). Does nothing unless this user turned push on in this browser.
 */
export function PushKeeper({ config, userId }: { config: PushWebConfig | null; userId: string }) {
  useEffect(() => {
    const stored = storedPush();
    if (!config || !stored || stored.userId !== userId) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    void (async () => {
      try {
        if (Date.now() - stored.refreshedAt > REFRESH_MS || stored.config.vapidKey !== config.vapidKey) {
          const token = await subscribe(config);
          const r = await registerPushDeviceAction(token, stored.token);
          if (r.ok) savePush({ ...stored, token, deviceId: r.deviceId, config, refreshedAt: Date.now() });
        }
        const off = await showWhileOpen(config);
        if (cancelled) off();
        else stop = off;
      } catch {
        // Try again on the next page load; the device keeps its last token meanwhile.
      }
    })();
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [config, userId]);
  return null;
}
