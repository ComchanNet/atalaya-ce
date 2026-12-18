import { describe, expect, it } from "vitest";
import { csvCell, csvRow, summaryOf, type AuditLike } from "@/lib/audit-format";

const event = (
  action: string,
  details: Record<string, unknown>,
  extra: Partial<AuditLike> = {},
): AuditLike => ({
  id: 7,
  occurredAt: new Date("2026-12-18T10:00:00Z"),
  actorKind: "user",
  actorUserId: "u1",
  action,
  commandId: null,
  details,
  ip: null,
  ...extra,
});
const names = new Map([
  ["u1", "Ada"],
  ["u2", "Vera"],
]);

describe("audit wording", () => {
  it("says what happened in one line", () => {
    expect(summaryOf(event("cli.command", { command: "reboot", classification: "dangerous" }), names)).toBe(
      "reboot · dangerous, confirmed",
    );
    expect(
      summaryOf(event("cli.finished", { command: "get tx", status: "succeeded", reply: "> 22" }), names),
    ).toBe("get tx · succeeded: > 22");
    expect(
      summaryOf(
        event("config.change_finished", {
          status: "applied",
          outcomes: [{ key: "tx", from: 22, to: 20, outcome: "applied" }],
        }),
        names,
      ),
    ).toBe("applied: tx 22 → 20 (applied)");
    expect(
      summaryOf(event("grant.changed", { userId: "u2", role: "admin", previousRole: "editor" }), names),
    ).toBe("Vera as admin (was editor)");
  });

  it("writes paths as hops", () => {
    expect(summaryOf(event("repeater.route_chosen", { route: "1:a17f" }), names)).toBe("A1 → 7F");
    expect(summaryOf(event("repeater.route_added", { route: "2:a1b2c3d4" }), names)).toBe("A1B2 → C3D4");
    expect(summaryOf(event("repeater.route_chosen", { route: "flood" }), names)).toBe("Flood");
    expect(summaryOf(event("repeater.route_forgotten", { route: "1:" }), names)).toBe("Direct, no relay");
  });
});

describe("audit CSV", () => {
  it("quotes what needs quoting and defuses spreadsheet formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('say "hi", twice')).toBe('"say ""hi"", twice"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell(null)).toBe("");
  });

  it("writes one row per event with the actor's name and the details as JSON", () => {
    const row = csvRow(event("cli.command", { command: "=1+1" }, { commandId: "c1", ip: "10.0.0.7" }), names);
    expect(row).toBe(
      `7,2026-12-18T10:00:00.000Z,Ada,user,cli.command,'=1+1,c1,10.0.0.7,"{""command"":""=1+1""}"`,
    );
  });
});
