import type { ReactNode } from "react";
import Link from "next/link";
import { buildCharts, GAP_REASON, type Chart } from "@/lib/telemetry-charts";
import type { BatteryType } from "@/lib/battery";
import type { UnitSystem } from "@/lib/units";
import { cn } from "@/lib/utils";
import type { Database } from "@atalaya/db";
import { RANGES, telemetrySeries, type RangeKey } from "@/server/services/telemetry";
import { viewerTimeFormat } from "@/server/time-zone";

const PURPLE = "var(--color-primary)";
const TEAL = "var(--color-teal)";

const WHEN: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
};

async function xLabels(range: RangeKey, from: number, to: number): Promise<string[]> {
  if (range === "24h") return ["−24 h", "−18 h", "−12 h", "−6 h", "Now"];
  const fmt = await viewerTimeFormat(
    range === "1y" ? { month: "short", year: "2-digit" } : { month: "short", day: "numeric" },
    "en-US",
  );
  return [0, 0.25, 0.5, 0.75].map((f) => fmt.format(new Date(from + (to - from) * f))).concat("Now");
}

function duration(ms: number): string {
  const h = Math.round(ms / 3_600_000);
  if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))} min`;
  if (h < 48) return `${h} h`;
  return `${Math.round(h / 24)} days`;
}

export function isRange(v: string | undefined): v is RangeKey {
  return !!v && v in RANGES;
}

export async function TelemetryPanel({
  db,
  repeaterId,
  range,
  enabled,
  intervalMin,
  battery,
  units,
  request,
}: {
  db: Database;
  repeaterId: string;
  range: RangeKey;
  enabled: boolean;
  intervalMin: number;
  battery: BatteryType;
  /** The viewer's unit system, for temperature. */
  units: UnitSystem;
  /** A button to ask for a reading now, for those who may. */
  request?: ReactNode;
}) {
  const series = await telemetrySeries(db, repeaterId, range);
  const { charts, gaps } = buildCharts(series, units, battery);
  const labels = await xLabels(range, series.from, series.to);
  const whenFmt = await viewerTimeFormat(WHEN);
  const long = range === "24h" ? "the last 24 hours" : `the last ${RANGES[range].label}`;

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-[13px] text-muted-foreground">
            {enabled
              ? `Collected every ${intervalMin === 60 ? "hour" : `${intervalMin} minutes`} through the owner's radio.${range === "1y" ? " Daily averages." : ""}`
              : "Collection is off for this repeater."}
          </p>
          {request}
        </div>
        <div
          role="group"
          aria-label="Time range"
          className="flex gap-1 rounded-full border border-border p-1"
        >
          {(Object.keys(RANGES) as RangeKey[]).map((k) => (
            <Link
              key={k}
              href={`/repeaters/${repeaterId}?tab=telemetry&range=${k}`}
              scroll={false}
              aria-current={k === range ? "true" : undefined}
              className={cn(
                "inline-flex min-h-8 items-center rounded-full px-3.5 text-[13px] font-medium",
                k === range ? "bg-primary text-primary-foreground" : "text-foreground-2 hover:bg-muted",
              )}
            >
              {RANGES[k].label}
            </Link>
          ))}
        </div>
      </div>

      {gaps.length ? (
        <div className="rounded-xl border border-border bg-surface px-4 py-3 text-[13px]">
          <p className="font-medium">
            {gaps.length} gap{gaps.length === 1 ? "" : "s"} in {long}
          </p>
          <ul className="mt-1 grid gap-0.5 text-foreground-2">
            {gaps.slice(-6).map((g) => (
              <li key={g.from}>
                {whenFmt.format(g.from)} {g.open ? "until now" : `to ${whenFmt.format(g.to)}`} ·{" "}
                {duration(g.to - g.from)} · {GAP_REASON[g.reason] ?? g.reason}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {charts.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          {series.points.length
            ? `No readings in ${long}: every collection failed.`
            : `No telemetry in ${long} yet. The first collection runs within the hour.`}
        </p>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-4">
          {charts.map((c) => (
            <ChartCard key={c.key} chart={c} labels={labels} long={long} />
          ))}
        </div>
      )}
    </div>
  );
}

function ChartCard({ chart: c, labels, long }: { chart: Chart; labels: string[]; long: string }) {
  return (
    <article className="flex min-w-0 flex-col gap-2.5 rounded-[18px] border border-border px-4 pb-3 pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="font-display text-base font-semibold">{c.title}</h3>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-foreground-2">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-[3px] w-3.5 rounded-sm" style={{ background: PURPLE }} aria-hidden />
            {c.s1.label} <b className="font-semibold text-foreground">{c.s1.latest}</b>
          </span>
          {c.s2 ? (
            <span className="inline-flex items-center gap-1.5">
              <span
                className="w-3.5 border-t-[3px] border-dashed"
                style={{ borderColor: TEAL }}
                aria-hidden
              />
              {c.s2.label} <b className="font-semibold text-foreground">{c.s2.latest}</b>
            </span>
          ) : null}
        </div>
      </div>
      <div className="flex h-[124px] gap-2">
        <div className="flex w-10 shrink-0 flex-col justify-between text-right text-[11px] leading-none text-foreground-2">
          {c.s1.ticks.map((t, i) => (
            <span key={i}>{t}</span>
          ))}
        </div>
        <svg
          viewBox="0 0 100 40"
          preserveAspectRatio="none"
          className="h-full min-w-0 flex-1 overflow-visible"
          role="img"
          aria-label={`${c.title} over ${long}${c.bands.length ? `, with ${c.bands.length} gap${c.bands.length === 1 ? "" : "s"}` : ""}`}
        >
          {c.bands.map((b) => (
            <rect
              key={b.x}
              x={b.x}
              y={0}
              width={b.w}
              height={40}
              fill="var(--color-chart-gap)"
              fillOpacity={0.7}
            >
              <title>Gap: {b.label}</title>
            </rect>
          ))}
          <path
            d="M0 2H100M0 14H100M0 26H100M0 38H100"
            stroke="var(--color-chart-grid)"
            strokeWidth={1}
            vectorEffect="non-scaling-stroke"
          />
          <path d={c.s1.area} fill={PURPLE} fillOpacity={0.08} />
          <path
            d={c.s1.path}
            fill="none"
            stroke={PURPLE}
            strokeWidth={2}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
          {c.s2 ? (
            <path
              d={c.s2.path}
              fill="none"
              stroke={TEAL}
              strokeWidth={2}
              strokeDasharray="5 3"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
        <div className="flex w-10 shrink-0 flex-col justify-between text-[11px] leading-none text-teal-fg">
          {(c.s2?.ticks ?? []).map((t, i) => (
            <span key={i}>{t}</span>
          ))}
        </div>
      </div>
      <div className="mx-12 flex justify-between text-[11px] text-foreground-2">
        {labels.map((l) => (
          <span key={l}>{l}</span>
        ))}
      </div>
    </article>
  );
}
