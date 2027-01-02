import type { ReactNode } from "react";
import type { Route } from "next";
import Link from "next/link";
import { TimeAgo } from "@/components/time-ago";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TD, TH, TR } from "@/components/ui/table";
import { timeAgo } from "@/lib/format";
import { direction, distanceBetween, distanceText, offsetOf } from "@/lib/geo";
import {
  linkStrength,
  snrText,
  STRENGTH_LABEL,
  STRENGTH_STYLE,
  STRONG_FROM_DB,
  WEAK_BELOW_DB,
} from "@/lib/snr";
import type { MapTiles } from "@/lib/map-tiles";
import type { UnitSystem } from "@/lib/units";
import { cn } from "@/lib/utils";
import type { NeighboursView, PlacedNeighbour } from "@/server/services/neighbours";
import { viewerTimeFormat } from "@/server/time-zone";
import { ExpandableTable } from "./expandable-table";
import { NeighboursMap, type MapPlace } from "./neighbours-map";

const WHEN: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
};

/** Neighbors heard this recently are drawn bold on the map; older ones faded. */
const RECENT_MS = 24 * 3_600_000;

/** Rows the list starts with; the rest come with Show more. The map always has them all. */
const LIST_LIMIT = 10;

export type NeighbourSort = "signal" | "heard";

const OUTCOME_TEXT: Record<string, string> = {
  timeout: "got no reply",
  error: "failed",
  edge_offline: "could not run: the edge was offline",
  radio_offline: "could not run: the radio was not connected",
};

/**
 * A repeater's neighbor table: the nodes it hears directly, as a map of links styled by signal and
 * as a list. Read once a day; `request` is the button to read it now.
 */
export async function NeighboursPanel({
  repeaterName,
  here,
  view,
  units,
  tiles,
  sort,
  sortHref,
  status,
  request,
}: {
  repeaterName: string;
  /** The repeater's location, when the viewer may see it. */
  here: { lat: number; lon: number } | null;
  view: NeighboursView;
  units: UnitSystem;
  tiles: MapTiles | null;
  sort: NeighbourSort;
  sortHref: (s: NeighbourSort) => string;
  /** What is on its way and when the next read is due. */
  status: ReactNode;
  request?: ReactNode;
}) {
  const whenFmt = await viewerTimeFormat(WHEN);
  const snap = view.snapshot;
  const now = view.asOf.getTime();
  const rows = (snap?.neighbours ?? []).map((n) => {
    const at = here && n.lat !== null && n.lon !== null ? { lat: n.lat, lon: n.lon } : null;
    const metres = at && here ? distanceBetween(here, at) : null;
    const o = at && here ? offsetOf(here, at) : null;
    return { ...n, at, metres, where: o ? direction(o.east, o.north) : null };
  });
  rows.sort((a, b) =>
    sort === "heard"
      ? b.heardAt.getTime() - a.heardAt.getTime()
      : b.snr - a.snr || b.heardAt.getTime() - a.heardAt.getTime(),
  );
  const places: MapPlace[] = rows
    .filter((r) => r.at)
    .map((r) => ({
      id: r.prefix,
      name: label(r),
      lat: r.at!.lat,
      lon: r.at!.lon,
      href: r.repeaterId ? `/repeaters/${r.repeaterId}` : null,
      link: { snr: r.snr, heard: timeAgo(r.heardAt, now), recent: now - r.heardAt.getTime() < RECENT_MS },
    }));
  const unplaced = rows.length - places.length;
  const last = view.lastAttempt;
  const failed =
    last && last.outcome !== "ok" && (!snap || last.collectedAt > snap.collectedAt) ? last : null;

  // Tracks are minmax(0, …) so the table scrolls in its card on a phone instead of widening the page
  // (and the map with it). Side by side once this panel, not the window, has room for both.
  return (
    <div className="@container grid grid-cols-[minmax(0,1fr)] gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="grid gap-1">
          <p className="text-[13px] text-muted-foreground">
            {snap ? (
              <>
                Read <TimeAgo date={snap.collectedAt} /> ({whenFmt.format(snap.collectedAt)}) ·{" "}
                {snap.complete
                  ? `${rows.length} neighbor${rows.length === 1 ? "" : "s"}.`
                  : `${rows.length} of ${snap.total ?? "?"} read.`}
              </>
            ) : (
              "Not read yet."
            )}{" "}
            Read once a day through the owner&apos;s radio.
          </p>
          {status}
        </div>
        {request}
      </div>

      {failed ? (
        <Alert variant="info">
          The last read, <TimeAgo date={failed.collectedAt} />, {OUTCOME_TEXT[failed.outcome] ?? "failed"}
          {failed.error ? `: ${failed.error}` : "."}
        </Alert>
      ) : null}
      {snap && !snap.complete ? (
        <Alert variant="info">
          {repeaterName} stopped answering part-way through its table{snap.error ? ` (${snap.error})` : ""}.
          The rest is read again shortly.
        </Alert>
      ) : null}
      {snap?.source === "cli" ? (
        <Alert>
          This repeater&apos;s firmware answers only with what fits in one reply, so some neighbors may be
          missing. Firmware v1.9 or later reads the whole table.
        </Alert>
      ) : null}

      {snap && rows.length ? (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 @4xl:grid-cols-[minmax(0,380px)_minmax(630px,1fr)]">
          <div className="grid max-w-[480px] grid-cols-[minmax(0,1fr)] gap-2">
            {here ? (
              <>
                <NeighboursMap
                  here={{ name: repeaterName, ...here }}
                  others={places}
                  units={units}
                  tiles={tiles}
                  label={`Neighbors of ${repeaterName}`}
                />
                <Legend />
                {unplaced ? (
                  <p className="text-xs text-muted-foreground">
                    {unplaced === 1 ? "1 neighbor has" : `${unplaced} neighbors have`} no known position.
                  </p>
                ) : null}
              </>
            ) : (
              <p className="rounded-[20px] border border-dashed border-primary-selected bg-surface p-6 text-center text-[13px] text-muted-foreground">
                The map appears once this repeater&apos;s location is known.
              </p>
            )}
          </div>
          <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-[17px]">Heard directly</CardTitle>
                <CardDescription>Zero-hop neighbors, as {repeaterName} reports them</CardDescription>
              </div>
              <div
                role="group"
                aria-label="Sort"
                className="flex gap-1 rounded-full border border-border p-1"
              >
                {(["signal", "heard"] as const).map((s) => (
                  <Link
                    key={s}
                    href={sortHref(s) as Route}
                    aria-current={sort === s ? "true" : undefined}
                    className={cn(
                      "rounded-full px-3 py-1 text-xs font-semibold",
                      sort === s
                        ? "bg-primary-soft text-primary-strong"
                        : "text-muted-foreground hover:bg-muted",
                    )}
                  >
                    {s === "signal" ? "Strongest" : "Latest"}
                  </Link>
                ))}
              </div>
            </CardHeader>
            <CardContent className="px-2">
              <ExpandableTable
                className="min-w-[560px]"
                limit={LIST_LIMIT}
                head={
                  <TR>
                    <TH>Node</TH>
                    <TH>Signal</TH>
                    <TH>Heard</TH>
                    <TH>Distance</TH>
                    <TH>Prefix</TH>
                  </TR>
                }
                rows={rows.map((r) => {
                  const strength = linkStrength(r.snr);
                  return (
                    <TR key={r.prefix}>
                      <TD>
                        <NodeName n={r} />
                      </TD>
                      <TD className="whitespace-nowrap">
                        <Badge variant={STRENGTH_STYLE[strength].badge}>{STRENGTH_LABEL[strength]}</Badge>{" "}
                        <span className="tabular-nums text-[13px]">{snrText(r.snr)}</span>
                      </TD>
                      <TD className="whitespace-nowrap text-[13px]" title={whenFmt.format(r.heardAt)}>
                        <TimeAgo date={r.heardAt} />
                      </TD>
                      <TD className="whitespace-nowrap text-[13px] text-muted-foreground">
                        {r.metres !== null ? `${distanceText(r.metres, units)} ${r.where}` : "—"}
                      </TD>
                      <TD className="font-mono text-xs text-muted-foreground">{r.prefix.toUpperCase()}</TD>
                    </TR>
                  );
                })}
              />
            </CardContent>
          </Card>
        </div>
      ) : snap ? (
        <p className="text-[13px] text-muted-foreground">{repeaterName} reports no neighbors.</p>
      ) : null}
    </div>
  );
}

function label(n: PlacedNeighbour): string {
  return n.name ?? n.prefix.toUpperCase();
}

function NodeName({ n }: { n: PlacedNeighbour }) {
  if (n.ambiguous.length)
    return (
      <span className="text-[13px]" title={n.ambiguous.join(", ")}>
        <span className="font-mono text-xs">{n.prefix.toUpperCase()}</span>{" "}
        <span className="text-muted-foreground">· {n.ambiguous.length} nodes share this prefix</span>
      </span>
    );
  if (n.restricted)
    return <span className="text-[13px] text-muted-foreground">A repeater not shared with you</span>;
  if (n.repeaterId)
    return (
      <Link
        href={`/repeaters/${n.repeaterId}` as Route}
        className="font-medium text-primary-strong hover:underline"
      >
        {n.name}
      </Link>
    );
  if (n.name) return <span className="font-medium">{n.name}</span>;
  if (n.known) return <span className="text-[13px] text-muted-foreground">Unnamed contact</span>;
  return <span className="text-[13px] text-muted-foreground">Not in the radio&apos;s contacts</span>;
}

function Legend() {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Link strength">
      {(["strong", "fair", "weak"] as const).map((s) => (
        <li key={s} className="flex items-center gap-1.5">
          <svg width="22" height="6" aria-hidden>
            <line
              x1="1"
              y1="3"
              x2="21"
              y2="3"
              stroke={STRENGTH_STYLE[s].color}
              strokeWidth="2"
              strokeLinecap="round"
              {...(STRENGTH_STYLE[s].dash ? { strokeDasharray: STRENGTH_STYLE[s].dash } : {})}
            />
          </svg>
          {STRENGTH_LABEL[s]}
          {s === "strong" ? ` (≥ ${STRONG_FROM_DB} dB)` : s === "weak" ? ` (< ${WEAK_BELOW_DB} dB)` : ""}
        </li>
      ))}
      <li>Faded: not heard in the last day</li>
    </ul>
  );
}
