"use client";
import { Search } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { roleLabel, type Role } from "@atalaya/auth-policy";
import { TimeAgo } from "@/components/time-ago";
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
  propertyId: string | null;
  propertyName: string | null;
  role: string;
  shared: boolean;
  ownerName: string;
  /** From the latest telemetry: online, stale, offline or unknown. */
  health: "online" | "stale" | "offline" | "unknown";
  batteryPct: number | null;
  lowBattery: boolean;
}

const healthLabel = {
  online: { label: "Online", variant: "success", dot: "bg-success" },
  stale: { label: "Stale", variant: "warning", dot: "bg-warning" },
  offline: { label: "Offline", variant: "destructive", dot: "bg-destructive" },
} as const;

/** Problems with access win; a working repeater shows how recently it was heard. */
export function badgeOf(r: ListItem) {
  if ((r.status === "ready" || r.status === "partial") && r.health !== "unknown")
    return healthLabel[r.health];
  const s = statusOf(r.status);
  return { label: s.label, variant: s.variant, dot: dot[r.status] ?? "bg-neutral" };
}

function BatteryIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      aria-hidden
      className="size-3.5"
    >
      <rect x="2.5" y="7" width="17" height="10" rx="2" />
      <path d="M21.5 10.5v3" strokeLinecap="round" />
    </svg>
  );
}

const dot: Record<string, string> = {
  ready: "bg-success",
  partial: "bg-warning",
  reading: "bg-primary",
  untrusted: "bg-warning",
  unsupported: "bg-destructive",
  read_failed: "bg-destructive",
};

export function RepeaterIcon() {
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
  const [prop, setProp] = useState<string>("all");
  const needle = q.trim().toLowerCase();
  const props = new Map<string, { name: string; count: number }>();
  for (const r of items) {
    const key = r.propertyId ?? "none";
    const p = props.get(key) ?? { name: r.propertyName ?? "No property", count: 0 };
    p.count++;
    props.set(key, p);
  }
  const pills = [
    ["all", "All", items.length] as const,
    ...[...props.entries()]
      .sort(([a, x], [b, y]) => (a === "none" ? 1 : b === "none" ? -1 : x.name.localeCompare(y.name)))
      .map(([k, p]) => [k, p.name, p.count] as const),
  ];
  const shown = items.filter(
    (r) =>
      (prop === "all" || (r.propertyId ?? "none") === prop) &&
      (!needle || r.name.toLowerCase().includes(needle) || r.publicKey.startsWith(needle)),
  );

  return (
    <>
      {props.size > 1 || (props.size === 1 && !props.has("none")) ? (
        <div role="group" aria-label="Property" className="flex flex-wrap gap-1.5">
          {pills.map(([k, name, count]) => (
            <button
              key={k}
              type="button"
              aria-pressed={prop === k}
              onClick={() => setProp(k)}
              className={cn(
                "min-h-9 rounded-full border px-3.5 text-[13px] font-medium",
                prop === k
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-foreground-2 hover:border-primary-selected",
              )}
            >
              {name} <span className="opacity-75">{count}</span>
            </button>
          ))}
        </div>
      ) : null}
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
          const s = badgeOf(r);
          const pending = r.status === "pending";
          return (
            <Link
              key={r.id}
              href={`/repeaters/${r.id}`}
              aria-current={on ? "page" : undefined}
              className={cn(
                "flex w-full items-start gap-3 rounded-[14px] border p-3 text-left",
                pending
                  ? "border-dashed border-primary-selected bg-card"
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
                      s.dot,
                    )}
                  />
                )}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]">
                    {r.name}
                  </span>
                  <span className={cn("whitespace-nowrap text-xs font-medium", textTone[s.variant])}>
                    {s.label}
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">
                  {pending ? (
                    `Login sent via ${r.radioName} · waiting for reply`
                  ) : (
                    <>
                      {r.firmwareVersion ? `v${r.firmwareVersion}` : "Firmware unknown"} · heard{" "}
                      <TimeAgo date={r.lastSeenAt} />
                    </>
                  )}
                </span>
                <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-foreground-2">
                  {r.batteryPct !== null ? (
                    <span
                      className={cn(
                        "inline-flex items-center gap-1",
                        r.lowBattery && "font-semibold text-destructive-fg",
                      )}
                      title={r.lowBattery ? "Low battery" : "Battery (estimated)"}
                    >
                      <BatteryIcon />
                      {r.batteryPct}%
                    </span>
                  ) : null}
                  <span>
                    {r.shared
                      ? `${roleLabel[r.role as Role]} · shared by ${r.ownerName}`
                      : `via ${r.radioName}`}
                  </span>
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
