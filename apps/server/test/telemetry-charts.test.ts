import { describe, expect, it } from "vitest";
import { buildCharts, findGaps } from "@/lib/telemetry-charts";
import { formatMeasure } from "@/lib/units";
import type { SeriesPoint } from "@/server/services/telemetry";

const HOUR = 3_600_000;
const blank = {
  batteryMv: null,
  temperatureC: null,
  noiseFloor: null,
  lastRssi: null,
  lastSnr: null,
  uptimeS: null,
  packetsRecv: null,
  packetsSent: null,
  recvFlood: null,
  recvDirect: null,
  recvErrors: null,
  sentFlood: null,
  sentDirect: null,
  floodDups: null,
  directDups: null,
  errEvents: null,
  txAirtimeS: null,
  rxAirtimeS: null,
  txQueueLen: null,
};
const ok = (t: number, batteryMv = 3900): SeriesPoint => ({
  ...blank,
  t,
  ok: true,
  outcome: "ok",
  batteryMv,
});
const bad = (t: number, outcome: SeriesPoint["outcome"]): SeriesPoint => ({
  ...blank,
  t,
  ok: false,
  outcome,
});

describe("telemetry gaps", () => {
  const to = 168 * HOUR;
  it("marks failed collections and silent stretches, not the time before the first sample", () => {
    const points = [
      ...Array.from({ length: 50 }, (_, i) => ok((10 + i) * HOUR)), // starts at hour 10
      ...Array.from({ length: 6 }, (_, i) => bad((60 + i) * HOUR, "edge_offline")),
      ...Array.from({ length: 30 }, (_, i) => ok((66 + i) * HOUR)),
      // hours 96–99 recorded nothing at all
      ...Array.from({ length: 68 }, (_, i) => ok((100 + i) * HOUR)),
    ];
    expect(findGaps(points, to, HOUR)).toEqual([
      { from: 59 * HOUR, to: 66 * HOUR, reason: "edge_offline", open: false },
      { from: 95 * HOUR, to: 100 * HOUR, reason: "missing", open: false },
    ]);
  });

  it("leaves a gap open when the repeater has been unheard since", () => {
    const points = [ok(1 * HOUR), ok(2 * HOUR), bad(3 * HOUR, "timeout"), bad(4 * HOUR, "timeout")];
    expect(findGaps(points, 6 * HOUR, HOUR)).toEqual([
      { from: 2 * HOUR, to: 6 * HOUR, reason: "timeout", open: true },
    ]);
    expect(findGaps([ok(1 * HOUR), ok(2 * HOUR)], 2.5 * HOUR, HOUR)).toEqual([]);
  });
});

describe("telemetry charts", () => {
  it("draws only the metrics the repeater reports, broken where data is missing", () => {
    const points = [
      ok(0),
      ok(HOUR, 4000),
      bad(2 * HOUR, "radio_offline"),
      ok(3 * HOUR, 3800),
      ok(4 * HOUR, 3700),
    ];
    const { charts, gaps } = buildCharts({ from: 0, to: 4 * HOUR, stepMs: HOUR, points });
    expect(charts.map((c) => c.key)).toEqual(["battery"]);
    const battery = charts[0]!;
    // Two separate runs: the line is broken at the gap.
    expect(battery.s1.path.match(/M/g)).toHaveLength(2);
    expect(battery.s1.latest).toBe("3.70 V");
    expect(battery.s2?.latest).toBe("40%");
    expect(battery.dual).toBe(true);
    expect(battery.s2?.ticks).toHaveLength(4);
    expect(battery.bands).toEqual([{ x: 25, w: 50, label: "radio offline" }]);
    expect(gaps).toHaveLength(1);
  });

  it("charts receive errors apart from the error flags", () => {
    const point = (t: number, recvErrors: number | null): SeriesPoint => ({
      ...ok(t),
      errEvents: 0,
      recvErrors,
    });
    const chartsOf = (points: SeriesPoint[]) =>
      buildCharts({ from: 0, to: 2 * HOUR, stepMs: HOUR, points }).charts;
    const charts = chartsOf([point(0, 141_950), point(HOUR, 142_000)]);
    expect(charts.find((c) => c.key === "recvErrors")?.s1.latest).toBe("142,000");
    expect(charts.find((c) => c.key === "errors")?.s1.latest).toBe("0");
    // Firmware that does not count them has no chart, rather than a flat zero.
    expect(chartsOf([point(0, null)]).map((c) => c.key)).not.toContain("recvErrors");
  });

  it("keeps counter axes at zero or above, with distinct whole-number ticks", () => {
    // One real sample: counters far apart, an error count of zero, a negative signal.
    const sample: SeriesPoint = {
      ...blank,
      t: 0,
      ok: true,
      outcome: "ok",
      packetsRecv: 1_694_854,
      packetsSent: 62_042,
      errEvents: 0,
      txQueueLen: 0,
      lastRssi: -47,
      noiseFloor: -120,
    };
    const { charts } = buildCharts({ from: 0, to: HOUR, stepMs: HOUR, points: [sample] });
    const ticks = (key: string) => charts.find((c) => c.key === key)!.s1.ticks;
    expect(ticks("packets").every((t) => Number(t) >= 0)).toBe(true);
    expect(ticks("errors")).toEqual(["3", "2", "1", "0"]);
    expect(ticks("queue")).toEqual(["3", "2", "1", "0"]);
    // Signal is not a count: it stays negative.
    expect(ticks("signal").every((t) => Number(t) < 0)).toBe(true);
  });
});

describe("units", () => {
  const warm = (t: number, temperatureC: number | null): SeriesPoint => ({ ...ok(t), temperatureC });
  const series = (points: SeriesPoint[]) => ({ from: 0, to: 4 * HOUR, stepMs: HOUR, points });

  it("converts and formats stored metric values", () => {
    expect(formatMeasure("temperature", 21.5, "metric")).toBe("21.5 °C");
    expect(formatMeasure("temperature", 21.5, "imperial")).toBe("70.7 °F");
    expect(formatMeasure("temperature", -40, "imperial")).toBe("-40.0 °F");
    expect(formatMeasure("temperature", 0, "imperial", 0)).toBe("32 °F");
    expect(formatMeasure("temperature", null, "imperial")).toBe("—");
    expect(formatMeasure("temperature", Number.NaN, "metric")).toBe("—");
  });

  it("shows temperature in the viewer's units, and leaves radio values alone", () => {
    const points = [warm(HOUR, 20), warm(2 * HOUR, 25), warm(3 * HOUR, 30)];
    const metric = buildCharts(series(points)).charts;
    const imperial = buildCharts(series(points), "imperial").charts;
    const temp = (cs: typeof metric) => cs.find((c) => c.key === "temperature")!;

    expect(temp(metric).s1.latest).toBe("30.0 °C");
    expect(temp(imperial).s1.latest).toBe("86.0 °F");
    // The axis is in the same units as the line (within rounding); the line's shape does not change.
    const ticksF = temp(imperial).s1.ticks.map(Number);
    temp(metric).s1.ticks.forEach((c, i) => expect(ticksF[i]).toBeCloseTo((Number(c) * 9) / 5 + 32, 0));
    expect(temp(imperial).s1.path).toBe(temp(metric).s1.path);
    // Battery voltage is the same in both systems.
    const battery = (cs: typeof metric) => cs.find((c) => c.key === "battery")!;
    expect(battery(imperial).s1.latest).toBe(battery(metric).s1.latest);
  });
});
