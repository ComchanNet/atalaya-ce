// Telemetry series to chart geometry, as in the design: a 100×40 viewBox, a solid first series with
// an area, an optional dashed second series (on its own right-hand axis when its unit differs), and
// shaded bands where samples are missing. Pure, so the gap rules are testable.
import { DEFAULT_UNITS, unitOf, type Quantity, type UnitSystem } from "@/lib/units";
import type { SeriesPoint } from "@/server/services/telemetry";
import { batteryPercent, type BatteryType } from "./battery";
import { digitsIn, type Digits } from "./locale";

type Metric = (p: SeriesPoint) => number | null;

interface SeriesSpec {
  label: string;
  unit: string;
  decimals: number;
  value: Metric;
  /** A measurement shown in the viewer's unit system; `value` and `unit` are then metric. */
  quantity?: Quantity;
}

interface ChartSpec {
  key: string;
  title: string;
  s1: SeriesSpec;
  s2?: SeriesSpec;
  /** The second series uses its own scale and right-hand axis. */
  dual?: boolean;
  /** Counts, durations and charge cannot be negative: the axis stops at zero. */
  zeroFloor?: boolean;
}

export interface Gap {
  from: number;
  to: number;
  /** Why: the outcome recorded in the gap, or `missing` when nothing was recorded. */
  reason: string;
  /** Still going at the end of the range. */
  open: boolean;
}

export interface ChartLine {
  label: string;
  latest: string;
  /** The lowest and highest shown; absent when nothing was read. */
  low?: string;
  high?: string;
  path: string;
  ticks: string[];
}

export interface Chart {
  key: string;
  title: string;
  s1: ChartLine & { area: string };
  s2?: ChartLine;
  dual: boolean;
  /** Gap bands in viewBox units. */
  bands: { x: number; w: number; label: string }[];
}

export const CHARTS: ChartSpec[] = [
  {
    key: "battery",
    zeroFloor: true,
    title: "Battery",
    s1: {
      label: "Voltage",
      unit: " V",
      decimals: 2,
      value: (p) => (p.batteryMv === null ? null : p.batteryMv / 1000),
    },
    s2: { label: "Charge (est.)", unit: "%", decimals: 0, value: (p) => batteryPercent(p.batteryMv) },
    dual: true,
  },
  {
    key: "temperature",
    title: "Temperature",
    s1: { label: "Board", unit: " °C", decimals: 1, value: (p) => p.temperatureC, quantity: "temperature" },
  },
  {
    key: "signal",
    title: "Signal (dBm)",
    s1: { label: "Last RSSI", unit: "", decimals: 0, value: (p) => p.lastRssi },
    s2: { label: "Noise floor", unit: "", decimals: 0, value: (p) => p.noiseFloor },
  },
  {
    key: "snr",
    title: "Last SNR (dB)",
    s1: { label: "SNR", unit: " dB", decimals: 2, value: (p) => p.lastSnr },
  },
  {
    key: "packets",
    zeroFloor: true,
    title: "Packets (total)",
    s1: { label: "Received", unit: "", decimals: 0, value: (p) => p.packetsRecv },
    s2: { label: "Sent", unit: "", decimals: 0, value: (p) => p.packetsSent },
  },
  {
    key: "received",
    zeroFloor: true,
    title: "Received",
    s1: { label: "Flood", unit: "", decimals: 0, value: (p) => p.recvFlood },
    s2: { label: "Direct", unit: "", decimals: 0, value: (p) => p.recvDirect },
  },
  {
    key: "recvErrors",
    zeroFloor: true,
    title: "Receive errors",
    s1: { label: "Failed packets", unit: "", decimals: 0, value: (p) => p.recvErrors },
  },
  {
    key: "sent",
    zeroFloor: true,
    title: "Sent",
    s1: { label: "Flood", unit: "", decimals: 0, value: (p) => p.sentFlood },
    s2: { label: "Direct", unit: "", decimals: 0, value: (p) => p.sentDirect },
  },
  {
    key: "dups",
    zeroFloor: true,
    title: "Duplicates",
    s1: { label: "Flood", unit: "", decimals: 0, value: (p) => p.floodDups },
    s2: { label: "Direct", unit: "", decimals: 0, value: (p) => p.directDups },
  },
  {
    key: "errors",
    zeroFloor: true,
    title: "Errors",
    s1: { label: "Errors", unit: "", decimals: 0, value: (p) => p.errEvents },
  },
  {
    key: "airtime",
    zeroFloor: true,
    title: "Air time (s)",
    s1: { label: "RX", unit: " s", decimals: 0, value: (p) => p.rxAirtimeS },
    s2: { label: "TX", unit: " s", decimals: 0, value: (p) => p.txAirtimeS },
  },
  {
    key: "uptime",
    zeroFloor: true,
    title: "Uptime (h)",
    s1: {
      label: "Uptime",
      unit: " h",
      decimals: 0,
      value: (p) => (p.uptimeS === null ? null : p.uptimeS / 3600),
    },
  },
  {
    key: "queue",
    zeroFloor: true,
    title: "Queue length",
    s1: { label: "Queued", unit: "", decimals: 0, value: (p) => p.txQueueLen },
  },
];

/**
 * Where the repeater went unheard: runs of failed collections, and stretches with no sample for
 * more than one and a half intervals. Nothing before the first sample counts: that is before
 * collection began.
 */
export function findGaps(points: SeriesPoint[], to: number, stepMs: number): Gap[] {
  const gaps: Gap[] = [];
  const limit = stepMs * 1.5;
  let lastOk: number | null = null;
  let reasons: string[] = [];
  let firstBad: number | null = null;
  for (const p of points) {
    if (!p.ok) {
      reasons.push(p.outcome);
      firstBad ??= p.t;
      continue;
    }
    const from = lastOk ?? firstBad;
    if (from !== null && (reasons.length || p.t - from > limit))
      gaps.push({ from, to: p.t, reason: mostCommon(reasons) ?? "missing", open: false });
    lastOk = p.t;
    reasons = [];
    firstBad = null;
  }
  const from = lastOk ?? firstBad;
  if (from !== null && (reasons.length || to - from > limit))
    gaps.push({ from, to, reason: mostCommon(reasons) ?? "missing", open: true });
  return gaps;
}

function mostCommon(xs: string[]): string | undefined {
  const n = new Map<string, number>();
  for (const x of xs) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export const GAP_REASON: Record<string, string> = {
  edge_offline: "edge offline",
  radio_offline: "radio offline",
  timeout: "no reply",
  error: "error",
  missing: "no data",
};

const Y_TOP = 2;
const Y_BOTTOM = 38;
const r2 = (n: number) => Math.round(n * 100) / 100;

function scale(values: number[], decimals: number, zeroFloor = false) {
  let min = Math.min(...values);
  let max = Math.max(...values);
  const floor = zeroFloor && min >= 0;
  if (min === max) {
    const pad = Math.abs(min) * 0.05 || 1;
    min -= pad;
    max += pad;
  } else {
    const pad = (max - min) * 0.08;
    min -= pad;
    max += pad;
  }
  if (floor) min = Math.max(0, min);
  // Whole numbers: room for four distinct ticks (3 2 1 0, not 1 0 -0 -1).
  if (decimals === 0 && max - min < 3) {
    const mid = (min + max) / 2;
    min = Math.round(mid) - 1; // whole bounds, so each tick sits on a whole number
    if (floor) min = Math.max(0, min);
    max = min + 3;
  }
  return { min, max, y: (v: number) => r2(Y_BOTTOM - ((v - min) / (max - min)) * (Y_BOTTOM - Y_TOP)) };
}

function ticksOf(min: number, max: number, decimals: number, digits: Digits): string[] {
  return [0, 1, 2, 3].map((i) => {
    const v = Number((max - ((max - min) * i) / 3).toFixed(decimals));
    return digits(v === 0 ? 0 : v, decimals, { group: false }); // never "-0"
  });
}

/** Line segments, broken at gaps and at missing values. */
function linePaths(
  points: SeriesPoint[],
  value: Metric,
  x: (t: number) => number,
  y: (v: number) => number,
  stepMs: number,
): { line: string; area: string } {
  let line = "";
  let area = "";
  let run: [number, number][] = [];
  const flush = () => {
    if (run.length === 1) run.push([Math.min(100, run[0]![0] + 0.4), run[0]![1]]);
    if (run.length) {
      line += run.map(([px, py], i) => `${i ? "L" : "M"}${px} ${py}`).join("") + " ";
      area +=
        `M${run[0]![0]} ${Y_BOTTOM}` +
        run.map(([px, py]) => `L${px} ${py}`).join("") +
        `L${run.at(-1)![0]} ${Y_BOTTOM}Z `;
    }
    run = [];
  };
  let prevT: number | null = null;
  for (const p of points) {
    const v = p.ok ? value(p) : null;
    if (v === null || (prevT !== null && p.t - prevT > stepMs * 1.5)) flush();
    if (v !== null) run.push([x(p.t), y(v)]);
    prevT = p.ok ? p.t : prevT;
    if (!p.ok) prevT = null;
  }
  flush();
  return { line: line.trim(), area: area.trim() };
}

function latestOf(points: SeriesPoint[], s: SeriesSpec, digits: Digits): string {
  for (let i = points.length - 1; i >= 0; i--) {
    const v = points[i]!.ok ? s.value(points[i]!) : null;
    if (v !== null) return `${digits(v, s.decimals)}${s.unit}`;
  }
  return "—";
}

function rangeOf(values: number[], s: SeriesSpec, digits: Digits) {
  if (!values.length) return {};
  const text = (v: number) => `${digits(v, s.decimals)}${s.unit}`;
  return { low: text(Math.min(...values)), high: text(Math.max(...values)) };
}

/** A chart in words, for those who do not see it. */
export function chartLabel(c: Chart, period: string): string {
  const line = (s: ChartLine) =>
    `${s.label}: ${s.low === undefined ? "nothing read" : `lowest ${s.low}, highest ${s.high}, latest ${s.latest}`}`;
  const gaps = c.bands.length ? ` ${c.bands.length} gap${c.bands.length === 1 ? "" : "s"}.` : "";
  return `${c.title} over ${period}. ${[c.s1, ...(c.s2 ? [c.s2] : [])].map(line).join(". ")}.${gaps}`;
}

/** A series in the viewer's units: converted values (so lines, ticks and latest agree) and suffix. */
function inUnits(s: SeriesSpec, units: UnitSystem): SeriesSpec {
  if (!s.quantity) return s;
  const unit = unitOf(s.quantity, units);
  return {
    ...s,
    unit: unit.suffix,
    value: (p) => {
      const v = s.value(p);
      return v === null ? null : unit.convert(v);
    },
  };
}

export function buildCharts(
  series: { from: number; to: number; stepMs: number; points: SeriesPoint[] },
  units: UnitSystem = DEFAULT_UNITS,
  battery: BatteryType = "li_ion",
  digits: Digits = digitsIn("en"),
): {
  charts: Chart[];
  gaps: Gap[];
} {
  const { from, to, stepMs, points } = series;
  const x = (t: number) => r2(((t - from) / (to - from)) * 100);
  const gaps = findGaps(points, to, stepMs);
  const bands = gaps.map((g) => {
    const x0 = Math.max(0, x(g.from));
    const x1 = Math.min(100, x(g.to));
    return { x: x0, w: r2(Math.max(0.4, x1 - x0)), label: GAP_REASON[g.reason] ?? g.reason };
  });
  const charts: Chart[] = [];
  for (const chart of CHARTS) {
    const spec = {
      ...chart,
      s1: inUnits(chart.s1, units),
      ...(chart.key === "battery" && chart.s2
        ? { s2: { ...chart.s2, value: (p: SeriesPoint) => batteryPercent(p.batteryMv, battery) } }
        : chart.s2
          ? { s2: inUnits(chart.s2, units) }
          : {}),
    };
    const v1 = points
      .filter((p) => p.ok)
      .map(spec.s1.value)
      .filter((v): v is number => v !== null);
    const v2 = spec.s2
      ? points
          .filter((p) => p.ok)
          .map(spec.s2.value)
          .filter((v): v is number => v !== null)
      : [];
    if (!v1.length && !v2.length) continue;
    const dual = !!spec.dual && v2.length > 0;
    const left = scale(
      dual || !v2.length ? (v1.length ? v1 : v2) : [...v1, ...v2],
      v1.length ? spec.s1.decimals : spec.s2!.decimals,
      spec.zeroFloor,
    );
    const right = dual ? scale(v2, spec.s2!.decimals, spec.zeroFloor) : left;
    const l1 = linePaths(points, spec.s1.value, x, left.y, stepMs);
    const l2 = spec.s2 && v2.length ? linePaths(points, spec.s2.value, x, right.y, stepMs) : undefined;
    charts.push({
      key: spec.key,
      title: spec.title,
      dual,
      bands,
      s1: {
        label: spec.s1.label,
        latest: latestOf(points, spec.s1, digits),
        ...rangeOf(v1, spec.s1, digits),
        path: l1.line,
        area: l1.area,
        ticks: ticksOf(left.min, left.max, spec.s1.decimals, digits),
      },
      ...(spec.s2 && l2
        ? {
            s2: {
              label: spec.s2.label,
              latest: latestOf(points, spec.s2, digits),
              ...rangeOf(v2, spec.s2, digits),
              path: l2.line,
              ticks: dual ? ticksOf(right.min, right.max, spec.s2.decimals, digits) : [],
            },
          }
        : {}),
    });
  }
  return { charts, gaps };
}
