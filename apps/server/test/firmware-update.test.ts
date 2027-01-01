// What the radio page says about a device's firmware, from its report and the last update asked of it.
import type { FirmwareUpdate } from "@atalaya/protocol";
import { describe, expect, it } from "vitest";
import { updateNotice, type UpdateCommand } from "@/lib/firmware-update";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000);
const notice = (
  update: FirmwareUpdate | undefined,
  last: Partial<UpdateCommand> | null = null,
  over: { firmware?: string; here?: boolean; connected?: Date } = {},
) =>
  updateNotice({
    info: { firmware: over.firmware ?? "v1", ...(update ? { update } : {}) },
    here: over.here ?? true,
    last: last && { from: "v1", to: "v2", status: "succeeded", completedAt: ago(30), error: null, ...last },
    lastConnectedAt: over.connected ?? ago(3600),
    now: NOW,
  });

describe("newer firmware", () => {
  it("is offered where it can be installed", () => {
    expect(notice(undefined)).toBeNull();
    expect(notice({ checkedAt: NOW })).toBeNull();
    expect(notice({ version: "v2" })).toEqual({ state: "available", version: "v2", how: "here" });
    expect(notice({ version: "v2" }, null, { here: false })).toMatchObject({ how: "console" });
    expect(notice({ version: "v2", cable: true })).toMatchObject({ how: "cable" });
  });

  it("is being installed from the click until the device is back", () => {
    const asked = { status: "sent", completedAt: null };
    expect(notice({ version: "v2" }, asked)).toEqual({ state: "installing", to: "v2" });
    // Its answer, and a report on the same connection just after it.
    expect(notice({ version: "v2" }, {})).toMatchObject({ state: "installing" });
    expect(notice({ version: "v2" }, {}, { connected: ago(28) })).toMatchObject({ state: "installing" });
  });

  it("is installed once the device runs something else", () => {
    const done = { firmware: "v2", connected: ago(5) };
    expect(notice({}, {}, done)).toEqual({ state: "updated", firmware: "v2", at: ago(30) });
    expect(notice({}, { completedAt: ago(2 * 3600) }, done)).toBeNull();
    expect(notice({ version: "v3" }, {}, done)).toMatchObject({ state: "available", version: "v3" });
  });

  it("did not get installed, and why", () => {
    const back = { connected: ago(5) };
    expect(notice({ version: "v2", failed: "manifest HTTP 404" }, {}, back)).toEqual({
      state: "failed",
      to: "v2",
      error: "manifest HTTP 404",
      retry: true,
    });
    expect(notice({}, {}, back)).toMatchObject({
      error: expect.stringMatching(/old firmware/),
      retry: false,
    });
    expect(notice({ version: "v2" }, { completedAt: ago(700) })).toMatchObject({
      error: expect.stringMatching(/has not come back/),
    });
    const refused = { status: "failed", error: "This device knows of no newer firmware." };
    expect(notice({ version: "v2" }, refused)).toMatchObject({ error: refused.error, retry: true });
    expect(notice({ version: "v2" }, { status: "timeout" })).toMatchObject({ state: "failed" });
    // A day later it is offered again. One that was started on the device itself has no command.
    expect(notice({ version: "v2" }, { ...refused, completedAt: ago(90_000) })).toMatchObject({
      state: "available",
    });
    expect(notice({ version: "v2", failed: "no" }, null, { here: false })).toMatchObject({ retry: false });
  });
});
