"use client";
import { Bell } from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { Popover } from "radix-ui";
import { useCallback, useEffect, useState } from "react";
import { markNotificationsSeenAction } from "@/app/(app)/settings/notifications/actions";
import { NOTIFICATION_EVENT } from "@/components/live-refresh";
import { TimeAgo } from "@/components/time-ago";
import { attempt } from "@/lib/attempt";
import type { Inbox, InboxItem } from "@/server/notifications/inbox";

/** Recent notifications. Opening the list marks what it shows as read. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (): Promise<Inbox | null> => {
    try {
      const r = await fetch("/api/notifications", { cache: "no-store" });
      if (!r.ok) throw new Error(String(r.status));
      const next = (await r.json()) as Inbox;
      setInbox(next);
      setFailed(false);
      return next;
    } catch {
      setFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    const refresh = () => void load();
    refresh();
    window.addEventListener(NOTIFICATION_EVENT, refresh);
    return () => window.removeEventListener(NOTIFICATION_EVENT, refresh);
  }, [load]);

  const onOpenChange = async (next: boolean) => {
    setOpen(next);
    if (!next) {
      // Read, now that the list was closed.
      setInbox((i) => i && { unread: 0, items: i.items.map((n) => ({ ...n, unread: false })) });
      return;
    }
    const newest = (await load())?.items[0];
    if (newest?.unread) {
      const at = newest.at;
      await attempt(() => markNotificationsSeenAction(at));
    }
  };

  const unread = inbox?.unread ?? 0;
  return (
    <Popover.Root open={open} onOpenChange={(o) => void onOpenChange(o)}>
      <Popover.Trigger
        aria-label={`Notifications, ${unread || "none"} unread`}
        className="relative grid size-11 place-items-center rounded-xl border border-border bg-card text-foreground-2 hover:bg-muted data-[state=open]:bg-primary-soft max-sm:border-transparent max-sm:bg-transparent max-sm:data-[state=open]:bg-primary-soft"
      >
        <Bell className="size-5" strokeWidth={1.7} aria-hidden />
        {unread ? (
          <span
            aria-hidden
            className="absolute -right-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-[11px] font-semibold text-primary-foreground"
          >
            {unread}
          </span>
        ) : null}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="end"
          sideOffset={10}
          aria-label="Notifications"
          className="z-50 flex max-h-[min(560px,var(--radix-popover-content-available-height))] w-[380px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-[18px] border border-border bg-card shadow-pop"
        >
          <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5">
            <h2 className="font-display text-base font-semibold">Notifications</h2>
            <Link
              href="/settings/notifications"
              onClick={() => setOpen(false)}
              className="text-[13px] font-medium text-primary-strong hover:text-link-hover"
            >
              Choose what to get
            </Link>
          </div>
          {failed ? (
            <p role="alert" className="px-4 py-6 text-[13px] text-destructive-fg">
              Notifications could not be loaded. Close this and try again.
            </p>
          ) : !inbox ? (
            <p role="status" className="px-4 py-6 text-[13px] text-muted-foreground">
              Loading…
            </p>
          ) : inbox.items.length === 0 ? (
            <p className="px-4 py-6 text-[13px] text-muted-foreground">
              Nothing yet. What you choose to get by email or push is listed here too.
            </p>
          ) : (
            <ul className="overflow-y-auto">
              {inbox.items.map((n) => (
                <li key={n.id} className="border-b border-border-soft last:border-0">
                  {n.link ? (
                    <Link
                      href={n.link as Route}
                      onClick={() => void onOpenChange(false)}
                      className="block px-4 py-3 hover:bg-muted"
                    >
                      <Item item={n} />
                    </Link>
                  ) : (
                    <div className="px-4 py-3">
                      <Item item={n} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function Item({ item: n }: { item: InboxItem }) {
  return (
    <span className="grid gap-0.5 text-[13px] [overflow-wrap:anywhere]">
      <span className="flex items-baseline gap-2">
        {n.unread ? (
          <span className="size-2 shrink-0 self-center rounded-full bg-primary">
            <span className="sr-only">Unread: </span>
          </span>
        ) : null}
        <span className="flex-1 font-semibold">{n.title}</span>
        <span className="whitespace-nowrap text-xs text-muted-foreground">
          <TimeAgo date={n.at} />
        </span>
      </span>
      <span className="text-foreground-2">{n.body}</span>
    </span>
  );
}
