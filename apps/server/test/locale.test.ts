import { describe, expect, it } from "vitest";
import { concerns } from "@/lib/live-events";
import { digitsIn, isLocale, localeFrom, LOCALES } from "@/lib/locale";
import { clockTime } from "@/server/notifications/catalogue";

describe("locale", () => {
  it("takes the browser's favorite that can be written, and refuses the rest", () => {
    expect(localeFrom("de-DE,de;q=0.9,en;q=0.8")).toBe("de-DE");
    expect(localeFrom("en;q=0.5, fr-CA")).toBe("fr-CA");
    expect(localeFrom("xx-notalocale, *, sv;q=0.1")).toBe("sv");
    expect(localeFrom("de;q=0")).toBeNull();
    for (const none of [null, undefined, "", "*", ";;q=x"]) expect(localeFrom(none)).toBeNull();
    for (const bad of ["", "e", "en_US", "en-US; drop", "x".repeat(40), null])
      expect(isLocale(bad)).toBe(false);
    for (const l of LOCALES) expect(isLocale(l), l).toBe(true);
  });

  it("writes numbers and times as the locale does", () => {
    expect(digitsIn("en-US")(1234.5, 1)).toBe("1,234.5");
    expect(digitsIn("de-DE")(1234.5, 1)).toBe("1.234,5");
    expect(digitsIn("de-DE")(1234.5, 2, { group: false })).toBe("1234,50");
    const at = "2026-12-21T09:12:00Z";
    expect(clockTime(at, "UTC")).toBe("21 Dec, 09:12 UTC");
    expect(clockTime(at, "UTC", "en-US")).toMatch(/^Dec 21, 0?9:12/);
  });
});

describe("live events", () => {
  const [mine, other, edge] = ["1", "2", "3"].map((d) => `${d.repeat(8)}-0000-4000-8000-000000000000`) as [
    string,
    string,
    string,
  ];
  const on = {
    list: "/",
    mine: `/repeaters/${mine}`,
    other: `/repeaters/${other}`,
    edge: `/edges/${edge}`,
    settings: "/settings/account",
  };
  const pages = (event: Parameters<typeof concerns>[0]) =>
    Object.entries(on)
      .filter(([, path]) => concerns(event, path))
      .map(([name]) => name);

  it("refreshes only the pages that show what changed", () => {
    expect(pages({ kind: "command", id: "c", edgeId: edge, repeaterId: mine })).toEqual(["mine", "edge"]);
    expect(pages({ kind: "command", id: "c", edgeId: edge, repeaterId: null })).toEqual(["edge"]);
    // The list and other pages show how each repeater is; another repeater's own page does not.
    expect(pages({ kind: "repeater", id: mine })).toEqual(["list", "mine", "edge", "settings"]);
    expect(pages({ kind: "heard", id: "r", edgeId: edge, repeaterIds: [mine] })).toEqual([
      "list",
      "mine",
      "edge",
      "settings",
    ]);
    expect(pages({ kind: "heard", id: "r", edgeId: edge, repeaterIds: [] })).toEqual(["edge"]);
    expect(pages({ kind: "notification", id: "n" })).toEqual([]);
    // The menu on every page shows edges and radios.
    expect(pages({ kind: "edge", id: edge })).toEqual(Object.keys(on));
  });
});
