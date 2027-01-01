// What to tell the owner of a device about its firmware. The device looks for newer firmware and
// installs it by itself when asked; this puts what it says next to the last update asked of it. Pure.
import type { RadioInfo } from "@atalaya/protocol";

/** The last `update` command sent to a device. */
export interface UpdateCommand {
  /** What it ran, and what its owner was offered. */
  from: string | null;
  to: string | null;
  status: string;
  completedAt: Date | null;
  error: string | null;
}

export type UpdateNotice =
  /** Asked, or answered and away while it installs. */
  | { state: "installing"; to: string | null }
  | { state: "updated"; firmware: string; at: Date }
  /** `retry`: the same firmware can be asked for again. */
  | { state: "failed"; to: string | null; error: string; retry: boolean }
  /** `here`: Atalaya can install it. `cable`: nobody can but with a cable. `console`: the device's owner. */
  | { state: "available"; version: string; how: "here" | "cable" | "console" };

/** How long a device may take to come back before that is worth a word. It takes one to three minutes. */
const AWAY_MS = 10 * 60_000;
/** A connection reported this soon after its answer is still the one it answered on. */
const SAME_CONNECTION_MS = 5_000;
const SHOW_UPDATED_MS = 60 * 60_000;
const SHOW_FAILED_MS = 24 * 60 * 60_000;

export function updateNotice(input: {
  info: Pick<RadioInfo, "firmware" | "update"> | null;
  /** The device lets Atalaya install firmware. */
  here: boolean;
  last: UpdateCommand | null;
  lastConnectedAt: Date | null;
  now?: number;
}): UpdateNotice | null {
  const { info, here, last, lastConnectedAt, now = Date.now() } = input;
  const found = info?.update;
  const retry = here && !!found?.version && !found.cable;
  const failed = (error: string, to = last?.to ?? null): UpdateNotice => ({
    state: "failed",
    to,
    error,
    retry,
  });

  if (last && !last.completedAt) return { state: "installing", to: last.to };
  const done = last?.completedAt?.getTime() ?? 0;
  const same = !!last && info?.firmware === (last.from ?? undefined);
  if (last?.status === "succeeded" && same && !found?.failed && now - done < SHOW_FAILED_MS) {
    if ((lastConnectedAt?.getTime() ?? 0) > done + SAME_CONNECTION_MS)
      return failed("It came back with its old firmware.");
    return now - done < AWAY_MS
      ? { state: "installing", to: last.to }
      : failed("The device has not come back since it started.");
  }
  if (found?.failed) return failed(found.failed, found.version ?? null);
  if (last && last.status !== "succeeded" && same && now - done < SHOW_FAILED_MS)
    return failed(last.error ?? "The device did not answer.");
  if (found?.version)
    return {
      state: "available",
      version: found.version,
      how: found.cable ? "cable" : here ? "here" : "console",
    };
  if (last?.status === "succeeded" && !same && info?.firmware && now - done < SHOW_UPDATED_MS)
    return { state: "updated", firmware: info.firmware, at: last.completedAt! };
  return null;
}
