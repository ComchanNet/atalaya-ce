// What to tell the owner of a radio about firmware being written to it over USB. Pure.
import { flashProgressSchema, flashResultSchema, type FlashProgress } from "@atalaya/protocol";

/** The last `flash` command sent for a radio. */
export interface InstallCommand {
  name: string;
  to: string | null;
  status: string;
  completedAt: Date | null;
  error: string | null;
  /** What its step last reported. */
  data: unknown;
}

export type InstallNotice =
  | { state: "installing"; name: string; phase: FlashProgress["phase"]; percent: number | null }
  | { state: "installed"; firmware: string; at: Date; address: string | null }
  /** Installed, but the edge cannot connect to the radio on Wi-Fi. */
  | { state: "unreached"; error: string }
  | { state: "failed"; name: string; error: string };

const SHOW_INSTALLED_MS = 60 * 60_000;
const SHOW_FAILED_MS = 24 * 60 * 60_000;

export function installNotice(last: InstallCommand | null, now = Date.now()): InstallNotice | null {
  if (!last) return null;
  if (!last.completedAt) {
    const p = flashProgressSchema.safeParse(last.data);
    return {
      state: "installing",
      name: last.name,
      phase: p.success ? p.data.phase : "fetching",
      percent: p.success ? (p.data.percent ?? null) : null,
    };
  }
  const age = now - last.completedAt.getTime();
  if (last.status === "succeeded") {
    if (age > SHOW_INSTALLED_MS) return null;
    const d = (last.data ?? {}) as { firmware?: string; address?: { host: string } };
    return {
      state: "installed",
      firmware: d.firmware ?? last.to ?? last.name,
      at: last.completedAt,
      address: d.address?.host ?? null,
    };
  }
  if (age > SHOW_FAILED_MS) return null;
  const error = last.error ?? "The edge did not answer in time.";
  return flashResultSchema.safeParse(last.data).data?.phase === "unreached"
    ? { state: "unreached", error }
    : { state: "failed", name: last.name, error };
}

/** What the edge is doing, in the words of the page. */
export const PHASE_LABEL: Record<FlashProgress["phase"], string> = {
  fetching: "Sending the file to the edge",
  starting: "Putting the radio in its update mode",
  writing: "Writing the firmware",
  joining: "Connecting the radio to Wi-Fi",
  restarting: "Waiting for the radio to come back",
};
