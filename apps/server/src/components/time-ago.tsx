"use client";
import { useSyncExternalStore } from "react";
import { timeAgo } from "@/lib/format";

const EVERY_MS = 30_000;

// One clock for every time on the page. It also ticks when the page comes back into view: browsers
// slow timers down in the background.
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
const tick = () => listeners.forEach((l) => l());
const onVisible = () => {
  if (!document.hidden) tick();
};

function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    timer = setInterval(tick, EVERY_MS);
    document.addEventListener("visibilitychange", onVisible);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}

/** "5 minutes ago", kept current while the page is open. */
export function TimeAgo({ date }: { date: Date | string | null | undefined }) {
  const at = date ? new Date(date) : null;
  const text = () => timeAgo(at);
  const shown = useSyncExternalStore(subscribe, text, text);
  if (!at) return <>{shown}</>;
  return (
    <time dateTime={at.toISOString()} suppressHydrationWarning>
      {shown}
    </time>
  );
}
