"use client";
import type { Route } from "next";
import Link from "next/link";
import { useState } from "react";

interface Place {
  name: string;
  lat: number;
  lon: number;
}

/** View widths, in meters, the zoom buttons step through. */
const SPANS = [250, 500, 1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000, 200_000, 500_000];
const W = 300;
const H = 260;
/** Keep pins this far inside the edge (in view units). */
const EDGE = 14;

/** Meters east and north of `from`: flat-earth, which is close enough across a property. */
export function offsetOf(from: { lat: number; lon: number }, to: { lat: number; lon: number }) {
  const east = (to.lon - from.lon) * 111_320 * Math.cos((from.lat * Math.PI) / 180);
  const north = (to.lat - from.lat) * 110_540;
  return { east, north };
}

/** Great-circle distance in meters: the same from either end, at any range. */
export function distanceBetween(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function distanceText(m: number): string {
  return m < 1_000 ? `${Math.round(m)} m` : `${(m / 1_000).toFixed(m < 10_000 ? 1 : 0)} km`;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
function direction(east: number, north: number): string {
  const deg = ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8]!;
}

/** Whether a point `offset` meters away shows in a view `span` meters wide. */
function inView(o: { east: number; north: number }, span: number): boolean {
  const margin = (EDGE * span) / W;
  return Math.abs(o.east) <= span / 2 - margin && Math.abs(o.north) <= (span * H) / W / 2 - margin;
}

/**
 * The smallest view, 500 m or wider, that shows every neighbor within reach of the widest one.
 * Neighbors farther away than that do not set the zoom; 2 km when none is near.
 */
export function fittingSpan(offsets: { east: number; north: number }[]): number {
  const near = offsets.filter((o) => inView(o, SPANS.at(-1)!));
  if (!near.length) return 2_000;
  const i = SPANS.findIndex((s) => near.every((o) => inView(o, s)));
  return SPANS[Math.max(i, SPANS.indexOf(500))]!;
}

/** A round distance about a quarter of the view, for the scale bar and grid. */
function step(span: number): number {
  const target = span / 4;
  const nice = [50, 100, 200, 250, 500, 1_000, 2_000, 2_500, 5_000, 10_000, 20_000, 25_000, 50_000, 100_000];
  return nice.reduce((best, n) => (Math.abs(n - target) < Math.abs(best - target) ? n : best));
}

/**
 * Where a repeater is, and the other repeaters of its property around it. Drawn here from the
 * coordinates alone: no map tiles, so no one else learns where the repeaters are.
 */
export function LocationMap({ here, others }: { here: Place; others: (Place & { id: string })[] }) {
  const offsets = others.map((o) => ({ ...o, ...offsetOf(here, o) }));
  const [span, setSpan] = useState(() => fittingSpan(offsets));
  const scale = W / span; // view units per meter
  const grid = step(span);
  const at = (east: number, north: number) => ({ x: W / 2 + east * scale, y: H / 2 - north * scale });
  const zoom = (by: number) =>
    setSpan((s) => SPANS[Math.min(SPANS.length - 1, Math.max(0, SPANS.indexOf(s) + by))]!);

  const placed = offsets.map((o) => ({
    ...o,
    ...at(o.east, o.north),
    where: `${distanceText(distanceBetween(here, o))} ${direction(o.east, o.north)}`,
  }));
  const shown = placed.filter((o) => inView(o, span));
  const beyond = placed.filter((o) => !inView(o, span));

  const lines: { x?: number; y?: number }[] = [];
  for (let d = grid; d * scale <= W; d += grid) {
    lines.push({ x: W / 2 + d * scale }, { x: W / 2 - d * scale });
    if (d * scale <= H) lines.push({ y: H / 2 + d * scale }, { y: H / 2 - d * scale });
  }

  return (
    <section
      aria-label="Location"
      className="@container relative aspect-[30/26] w-full overflow-hidden rounded-[20px] border border-border bg-surface"
    >
      <svg viewBox={`0 0 ${W} ${H}`} className="absolute inset-0 size-full" aria-hidden>
        <rect width={W} height={H} fill="var(--color-surface)" />
        {lines.map((l, i) =>
          l.x !== undefined ? (
            <line key={i} x1={l.x} x2={l.x} y1={0} y2={H} stroke="var(--color-chart-grid)" strokeWidth={1} />
          ) : (
            <line key={i} y1={l.y} y2={l.y} x1={0} x2={W} stroke="var(--color-chart-grid)" strokeWidth={1} />
          ),
        )}
        {/* Rings at one and two grid steps from the repeater. */}
        {[1, 2].map((n) => (
          <circle
            key={n}
            cx={W / 2}
            cy={H / 2}
            r={grid * n * scale}
            fill="none"
            stroke="var(--color-primary-line)"
            strokeDasharray="3 4"
          />
        ))}
      </svg>

      {shown.map((o) => (
        <Link
          key={o.id}
          href={`/repeaters/${o.id}` as Route}
          aria-label={`${o.name}, ${o.where}`}
          title={`${o.name} · ${o.where}`}
          className="group absolute -mt-3.5 -ml-3.5 grid size-7 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-ring"
          style={{ left: `${(o.x / W) * 100}%`, top: `${(o.y / H) * 100}%` }}
        >
          <span className="size-3 rounded-full border-2 border-card bg-neutral shadow-sm transition-transform group-hover:scale-125" />
        </Link>
      ))}

      <div
        className="pointer-events-none absolute flex -translate-x-1/2 -translate-y-full flex-col items-center"
        style={{ left: "50%", top: "50%" }}
      >
        <span className="mb-1 max-w-40 rounded-xl bg-ink px-2.5 py-1 text-center text-xs [overflow-wrap:anywhere] font-semibold text-white">
          {here.name}
        </span>
        <svg width="26" height="32" viewBox="0 0 26 32" aria-hidden>
          <path
            d="M13 31s11-11.2 11-18.5A11 11 0 0 0 2 12.5C2 19.8 13 31 13 31z"
            fill="var(--color-primary)"
            stroke="white"
            strokeWidth="2"
          />
          <circle cx="13" cy="12.5" r="4" fill="white" />
        </svg>
      </div>

      <div className="absolute top-3 left-3 grid gap-1 rounded-lg border border-border bg-card px-2 py-1.5">
        <span
          aria-hidden
          className="block h-1.5 border-x-2 border-b-2 border-foreground-2"
          style={{ width: `${(grid * scale * 100) / W}cqw` }}
        />
        <span className="text-[11px] text-foreground-2">{distanceText(grid)}</span>
      </div>

      {beyond.length ? (
        <div
          className="absolute top-3 right-3 max-w-[60%] rounded-lg [overflow-wrap:anywhere] border border-border bg-card px-2 py-1 text-[11px] text-foreground-2"
          title={beyond.map((o) => `${o.name} · ${o.where}`).join("\n")}
        >
          {beyond.length === 1
            ? `${beyond[0]!.name} is ${beyond[0]!.where}`
            : `${beyond.length} more beyond this view`}
        </div>
      ) : null}

      <div className="absolute right-3 bottom-3 flex flex-col overflow-hidden rounded-[10px] border border-border bg-card">
        <button
          type="button"
          aria-label="Zoom in"
          disabled={span === SPANS[0]}
          onClick={() => zoom(-1)}
          className="size-9 border-b border-border text-lg text-foreground-2 hover:bg-muted disabled:opacity-40"
        >
          +
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          disabled={span === SPANS.at(-1)}
          onClick={() => zoom(1)}
          className="size-9 text-lg text-foreground-2 hover:bg-muted disabled:opacity-40"
        >
          −
        </button>
      </div>

      <div className="absolute bottom-3 left-3 rounded-lg border border-border bg-card px-2.5 py-1.5 font-mono text-xs text-foreground-2">
        {here.lat.toFixed(5)}, {here.lon.toFixed(5)}
      </div>
    </section>
  );
}

/** The map's place when the repeater reports no location. */
export function NoLocation({ read }: { read: boolean }) {
  return (
    <section
      aria-label="Location"
      className="grid aspect-[30/26] w-full place-items-center rounded-[20px] border border-dashed border-primary-selected bg-surface p-6 text-center text-[13px] text-muted-foreground"
    >
      {read
        ? "No location set. Enter its latitude and longitude in Device Settings to see it on a map."
        : "The map appears once the settings have been read."}
    </section>
  );
}
