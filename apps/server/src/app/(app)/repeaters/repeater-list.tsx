"use client";
import { Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { timeAgo } from "@/lib/format";
import { statusOf, textTone } from "@/lib/repeater-status";
import { cn } from "@/lib/utils";

export interface ListItem {
  id: string;
  name: string;
  publicKey: string;
  status: string;
  firmwareVersion: string | null;
  lastSeenAt: string | null;
  radioName: string;
  edgeName: string;
}

const dot: Record<string, string> = {
  ready: "bg-success",
  partial: "bg-warning",
  reading: "bg-primary",
  untrusted: "bg-warning",
  unsupported: "bg-destructive",
  read_failed: "bg-destructive",
};

function RepeaterIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M5 9a7 7 0 0 1 14 0M8.5 9a3.5 3.5 0 0 1 7 0" />
      <path d="M12 11v10M8 21h8" />
    </svg>
  );
}

export function RepeaterList({ items, selectedId }: { items: ListItem[]; selectedId?: string }) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = needle
    ? items.filter((r) => r.name.toLowerCase().includes(needle) || r.publicKey.startsWith(needle))
    : items;

  return (
    <>
      {items.length > 3 ? (
        <label className="flex h-10 items-center gap-2 rounded-xl border border-border bg-card px-3 text-muted-foreground">
          <Search className="size-4 shrink-0" aria-hidden />
          <span className="sr-only">Search repeaters</span>
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search name or key"
            className="min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none"
          />
        </label>
      ) : null}
      <div className="flex flex-col gap-2">
        {shown.map((r) => {
          const on = r.id === selectedId;
          const s = statusOf(r.status);
          const pending = r.status === "pending";
          return (
            <Link
              key={r.id}
              href={`/repeaters/${r.id}`}
              aria-current={on ? "page" : undefined}
              className={cn(
                "flex w-full items-start gap-3 rounded-[14px] border p-3 text-left",
                pending
                  ? "border-dashed border-[#B9A9FF] bg-card"
                  : on
                    ? "border-primary-selected bg-primary-soft"
                    : "border-border bg-card hover:border-primary-selected",
              )}
            >
              <span className="relative grid size-11 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-strong [&_svg]:size-5">
                <RepeaterIcon />
                {pending ? null : (
                  <span
                    aria-hidden
                    className={cn(
                      "absolute -bottom-0.5 -right-0.5 size-3 rounded-full border-2 border-card",
                      dot[r.status] ?? "bg-neutral",
                    )}
                  />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="truncate font-semibold text-foreground">{r.name}</span>
                  <span className={cn("whitespace-nowrap text-xs font-medium", textTone[s.variant])}>
                    {s.label}
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">
                  {pending
                    ? `Login sent via ${r.radioName} · waiting for reply`
                    : `${r.firmwareVersion ? `v${r.firmwareVersion}` : "Firmware unknown"} · heard ${timeAgo(r.lastSeenAt ? new Date(r.lastSeenAt) : null)}`}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-2">
                  <span>via {r.radioName}</span>
                  <span className="font-mono text-primary-strong">{r.publicKey.slice(0, 8)}</span>
                </span>
              </span>
            </Link>
          );
        })}
        {needle && shown.length === 0 ? (
          <p className="mx-1 my-2 text-muted-foreground">No repeaters match “{q}”.</p>
        ) : null}
      </div>
    </>
  );
}
