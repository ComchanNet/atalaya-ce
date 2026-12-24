import Link from "next/link";
import type { Database } from "@atalaya/db";
import { capabilitiesOf, type Role } from "@atalaya/auth-policy";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { actorOf, labelOf, summaryOf } from "@/lib/audit-format";
import { cn } from "@/lib/utils";
import { ACTIVITY_KINDS, repeaterActivity, type ActivityKind } from "@/server/services/audit";
import { viewerTimeFormat } from "@/server/time-zone";

const TIME: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
};

export const isActivityKind = (v: string | undefined): v is ActivityKind => !!v && v in ACTIVITY_KINDS;

/** The repeater's audit trail: who did what, from the append-only log. */
export async function ActivityPanel({
  db,
  repeaterId,
  role,
  userId,
  sp,
}: {
  db: Database;
  repeaterId: string;
  role: Role;
  userId: string;
  sp: { kind?: string; before?: string };
}) {
  const timeFmt = await viewerTimeFormat(TIME);
  const full = capabilitiesOf(role).has("history:read");
  const kind = isActivityKind(sp.kind) ? sp.kind : "all";
  const before = sp.before && /^\d+$/.test(sp.before) ? Number(sp.before) : undefined;
  const { events, names, more } = await repeaterActivity(db, {
    repeaterId,
    userId,
    full,
    kind,
    ...(before ? { before } : {}),
  });
  const base = `/repeaters/${repeaterId}?tab=activity`;
  const kinds = (Object.keys(ACTIVITY_KINDS) as ActivityKind[]).filter(
    (k) => full || k === "all" || k === "settings",
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13px] text-muted-foreground">
          {full
            ? "Everything done to this repeater, newest first. Passwords are never recorded."
            : "Your actions and the settings history, newest first."}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Show"
            className="flex flex-wrap gap-1 rounded-[22px] border border-border p-1"
          >
            {kinds.map((k) => (
              <Link
                key={k}
                href={`${base}${k === "all" ? "" : `&kind=${k}`}` as never}
                scroll={false}
                aria-current={k === kind ? "true" : undefined}
                className={cn(
                  "inline-flex min-h-8 items-center rounded-full px-3.5 text-[13px] font-medium",
                  k === kind ? "bg-primary text-primary-foreground" : "text-foreground-2 hover:bg-muted",
                )}
              >
                {ACTIVITY_KINDS[k].label}
              </Link>
            ))}
          </div>
          <a
            href={`/api/repeaters/${repeaterId}/activity.csv${kind === "all" ? "" : `?kind=${kind}`}`}
            className="inline-flex min-h-10 items-center rounded-full border border-border px-4 text-[13px] font-medium hover:border-primary-selected"
            download
          >
            Export CSV
          </a>
        </div>
      </div>

      {events.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          Nothing recorded{before ? " before this" : " yet"}.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table className="min-w-[680px]">
            <THead>
              <TR>
                <TH>Time</TH>
                <TH>Who</TH>
                <TH>What</TH>
                <TH>Details</TH>
              </TR>
            </THead>
            <TBody>
              {events.map((e) => {
                const summary = summaryOf(e, names);
                return (
                  <TR key={e.id}>
                    <TD className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                      {timeFmt.format(e.occurredAt)}
                    </TD>
                    <TD className="whitespace-nowrap">{actorOf(e, names)}</TD>
                    <TD className="whitespace-nowrap">{labelOf(e.action)}</TD>
                    <TD
                      className={cn(
                        "max-w-[420px] text-foreground-2 [overflow-wrap:anywhere]",
                        e.action.startsWith("cli.") && "font-mono text-xs",
                      )}
                    >
                      {summary || "—"}
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        </div>
      )}
      {more || before ? (
        <div className="flex gap-3 text-[13px]">
          {before ? (
            <Link
              href={`${base}${kind === "all" ? "" : `&kind=${kind}`}` as never}
              className="text-primary-strong"
            >
              Newest
            </Link>
          ) : null}
          {more ? (
            <Link
              href={`${base}${kind === "all" ? "" : `&kind=${kind}`}&before=${events.at(-1)!.id}` as never}
              className="text-primary-strong"
            >
              Older →
            </Link>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
