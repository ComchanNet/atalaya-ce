"use client";
import { useOptimistic, useSyncExternalStore } from "react";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/input";
import { useSave } from "@/lib/use-save";
import type { ZoneOption } from "@/server/time-zone";
import { setTimeZoneAction } from "./actions";

const AUTO = "";

const noChange = () => () => {};
const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The zone times are shown and exported in: the browser's, or one the user picks. */
export function TimeZonePicker({ current, options }: { current: string | null; options: ZoneOption[] }) {
  const [zone, setOptimistic] = useOptimistic(current ?? AUTO);
  const { pending, error, save } = useSave();
  // Known only in the browser; the server renders the label without it.
  const detected = useSyncExternalStore(noChange, browserZone, () => null);

  const choose = (value: string) => {
    if (value === zone) return;
    save(
      () => setOptimistic(value),
      () => setTimeZoneAction(value),
    );
  };

  return (
    <div className="grid max-w-md gap-1.5">
      <Label htmlFor="time-zone">Time zone</Label>
      <Select id="time-zone" value={zone} aria-busy={pending} onChange={(e) => choose(e.target.value)}>
        <option value={AUTO}>
          {detected
            ? `Automatic: this browser's (${detected.replace(/_/g, " ")})`
            : "Automatic: this browser's"}
        </option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
      {error ? (
        <p role="alert" className="text-xs text-destructive-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
