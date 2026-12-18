import { describe, expect, it } from "vitest";
import {
  normalRoute,
  parsePath,
  pickRoute,
  routeKey,
  routeOutcome,
  splitHops,
  type RouteStats,
} from "@/server/services/routes";

const path = (
  p: string,
  successes: number,
  failures: number,
  lastSuccessAt: Date | null = null,
): RouteStats => ({
  routeKey: `1:${p}`,
  route: { kind: "direct", path: p, hashSize: 1 },
  successes,
  failures,
  lastSuccessAt,
});
const flood: RouteStats = {
  routeKey: "flood",
  route: { kind: "flood" },
  successes: 9,
  failures: 0,
  lastSuccessAt: null,
};

describe("choosing the next route", () => {
  it("takes the path with the best success rate, never flood, and skips paths already tried", () => {
    const rows = [flood, path("a1", 3, 7), path("b2", 8, 2), path("c3", 1, 0)];
    expect(pickRoute(rows, new Set())).toMatchObject({ path: "b2" });
    expect(pickRoute(rows, new Set(["1:b2"]))).toMatchObject({ path: "c3" });
    expect(pickRoute(rows, new Set(["1:b2", "1:c3"]))).toMatchObject({ path: "a1" });
    expect(pickRoute(rows, new Set(["1:a1", "1:b2", "1:c3"]))).toBeUndefined();
  });

  it("tries a path no one has used yet, but not one that has only failed", () => {
    expect(pickRoute([path("a1", 0, 0)], new Set())).toMatchObject({ path: "a1" });
    expect(pickRoute([path("a1", 0, 3)], new Set())).toBeUndefined();
  });

  it("prefers the path that worked last when the rates tie", () => {
    const old = path("a1", 2, 2, new Date(1000));
    const recent = path("b2", 2, 2, new Date(2000));
    expect(pickRoute([old, recent], new Set())).toMatchObject({ path: "b2" });
  });
});

describe("what a command says about its route", () => {
  const ok = { index: 0, ok: true, durationMs: 10 };
  const fail = (code: "timeout" | "untrusted" | "unreachable" | "error") => ({
    index: 1,
    ok: false,
    code,
    error: "x",
    durationMs: 10,
  });
  it("reached when anything answered, a refusal included", () => {
    expect(routeOutcome("succeeded", [ok])).toBe("reached");
    expect(routeOutcome("failed", [ok, fail("timeout")])).toBe("reached");
    expect(routeOutcome("failed", [fail("untrusted")])).toBe("reached");
  });
  it("lost when nothing answered in time", () => {
    expect(routeOutcome("failed", [fail("timeout")])).toBe("lost");
    expect(routeOutcome("timeout", [])).toBe("lost");
  });
  it("nothing when the radio itself failed", () => {
    expect(routeOutcome("failed", [fail("unreachable")])).toBeNull();
    expect(routeOutcome("cancelled", [])).toBeNull();
  });
});

describe("typed paths", () => {
  it("reads hops of one size, in any common separator", () => {
    expect(parsePath("A1 7f")).toEqual({ kind: "direct", path: "a17f", hashSize: 1 });
    expect(parsePath("a1b2, c3d4")).toEqual({ kind: "direct", path: "a1b2c3d4", hashSize: 2 });
    expect(parsePath("a1 → 7f")).toEqual({ kind: "direct", path: "a17f", hashSize: 1 });
    expect(parsePath("")).toEqual({ kind: "direct", path: "", hashSize: 1 });
    expect(splitHops("a1b2c3d4", 2)).toEqual(["a1b2", "c3d4"]);
  });
  it("refuses mixed sizes, odd digits and paths too long", () => {
    expect(() => parsePath("a1 b2c3")).toThrow(/same number/);
    expect(() => parsePath("a1g")).toThrow(/hex digits/);
    expect(() => parsePath(Array(64).fill("aa").join(" "))).toThrow(/63 hops/);
    expect(() => parsePath(Array(22).fill("aabbcc").join(" "))).toThrow(/longer/);
  });
  it("keeps each hash size of a relay apart, but one route for a neighbour", () => {
    // The same relay at 1- and 2-byte hashes: two routes, each with its own record.
    expect(routeKey(parsePath("a1"))).toBe("1:a1");
    expect(routeKey(parsePath("a1b2"))).toBe("2:a1b2");
    expect(routeKey(normalRoute({ kind: "direct", path: "", hashSize: 3 }))).toBe("1:");
    expect(normalRoute({ kind: "direct", path: "a1b2", hashSize: 2 })).toEqual({
      kind: "direct",
      path: "a1b2",
      hashSize: 2,
    });
  });
});
