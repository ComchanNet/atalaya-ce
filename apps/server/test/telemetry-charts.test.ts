import { describe, expect, it } from "vitest";
import { buildCharts, findGaps } from "@/lib/telemetry-charts";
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
});
