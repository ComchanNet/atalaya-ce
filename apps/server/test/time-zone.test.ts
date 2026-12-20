import { describe, expect, it } from "vitest";
import { csvRow } from "@/lib/audit-format";
import { isoInZone, isTimeZone } from "@/lib/time-zone";

describe("isTimeZone", () => {
  it("accepts zone names the runtime knows", () => {
    for (const z of ["UTC", "America/Chicago", "Europe/London", "Asia/Kolkata", "Etc/GMT+5"])
      expect(isTimeZone(z)).toBe(true);
  });

  it("refuses anything else from the cookie", () => {
    for (const z of [
      undefined,
      null,
      "",
      "Mars/Olympus",
      "America/Chicago; path=/",
      "<script>",
      "x".repeat(65),
    ])
      expect(isTimeZone(z)).toBe(false);
  });
});

describe("isoInZone", () => {
  const at = new Date("2026-12-19T00:08:35.250Z");

  it("keeps UTC as toISOString writes it", () => {
    expect(isoInZone(at, "UTC")).toBe("2026-12-19T00:08:35.250Z");
  });

  it("writes the zone's clock with its offset, across the date line", () => {
    expect(isoInZone(at, "America/Chicago")).toBe("2026-12-18T18:08:35.250-06:00");
    expect(isoInZone(at, "Asia/Kolkata")).toBe("2026-12-19T05:38:35.250+05:30");
    expect(isoInZone(new Date("2026-07-01T12:00:00Z"), "America/Chicago")).toBe(
      "2026-07-01T07:00:00.000-05:00",
    );
  });

  it("names the same moment", () => {
    for (const z of ["America/Chicago", "Asia/Kolkata", "Pacific/Chatham", "Europe/London"])
      expect(new Date(isoInZone(at, z)).getTime()).toBe(at.getTime());
  });
});

describe("csvRow", () => {
  it("writes the time in the zone it is given", () => {
    const row = csvRow(
      {
        id: 1,
        occurredAt: at(),
        actorKind: "system",
        actorUserId: null,
        action: "x",
        commandId: null,
        ip: null,
        details: {},
      } as never,
      new Map(),
      "America/Chicago",
    );
    expect(row.split(",")[1]).toBe("2026-12-18T18:08:35.250-06:00");
  });
});

function at() {
  return new Date("2026-12-19T00:08:35.250Z");
}
