"use client";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { concerns, type UserEvent } from "@/lib/live-events";

/** Sent on `window` when the person has a new notification. */
export const NOTIFICATION_EVENT = "atalaya:notification";

const SOON_MS = 150;
/** At most one refresh in this time: a settings read sends an event per step. */
const EVERY_MS = 1_000;

/** Re-renders the page's server components when something it shows changes. */
export function LiveRefresh() {
  const router = useRouter();
  const pathname = usePathname();
  const path = useRef(pathname);
  useEffect(() => {
    path.current = pathname;
  }, [pathname]);
  useEffect(() => {
    const source = new EventSource("/api/events");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = 0;
    const refresh = () => {
      if (timer) return;
      timer = setTimeout(
        () => {
          timer = undefined;
          last = Date.now();
          router.refresh();
        },
        Math.max(SOON_MS, last + EVERY_MS - Date.now()),
      );
    };
    // Whatever happened while the connection was down was missed.
    let opened = false;
    source.onopen = () => {
      if (opened) {
        refresh();
        window.dispatchEvent(new Event(NOTIFICATION_EVENT));
      }
      opened = true;
    };
    source.onmessage = (e) => {
      let event: UserEvent;
      try {
        event = JSON.parse(e.data) as UserEvent;
      } catch {
        return;
      }
      if (event.kind === "notification") window.dispatchEvent(new Event(NOTIFICATION_EVENT));
      if (concerns(event, path.current)) refresh();
    };
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [router]);
  return null;
}
