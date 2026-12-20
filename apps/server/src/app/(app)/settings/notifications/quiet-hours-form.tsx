"use client";
import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Select } from "@/components/ui/input";
import { setQuietHoursWindowAction } from "./actions";

const label = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const TIMES = Array.from({ length: 48 }, (_, i) => i * 30);

/** Quiet hours: on or off, and from when to when on the user's clock. Saved at once. */
export function QuietHoursForm({
  initial,
  zone,
}: {
  initial: { start: number; end: number; zone: string } | null;
  /** The zone a change would be saved in. */
  zone: string;
}) {
  const [on, setOn] = useState(initial !== null);
  const [start, setStart] = useState(initial?.start ?? 22 * 60);
  const [end, setEnd] = useState(initial?.end ?? 7 * 60);
  const [savedZone, setSavedZone] = useState(initial?.zone ?? zone);
  const [error, setError] = useState<string | null>(null);
  const [pending, begin] = useTransition();

  const save = (next: { on: boolean; start: number; end: number }) => {
    setOn(next.on);
    setStart(next.start);
    setEnd(next.end);
    if (next.on && next.start === next.end) {
      setError("Start and end must differ.");
      return;
    }
    setError(null);
    begin(async () => {
      const r = await setQuietHoursWindowAction(next.on ? { start: next.start, end: next.end } : null);
      if (!r.ok) setError("Quiet hours could not be saved.");
      else if (r.zone) setSavedZone(r.zone);
    });
  };

  return (
    <div className="grid gap-3" aria-busy={pending}>
      <label className="flex items-center gap-3 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={on}
          onChange={(e) => save({ on: e.target.checked, start, end })}
        />
        Hold push notifications during quiet hours
      </label>
      {on ? (
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          From
          <Select
            value={String(start)}
            onChange={(e) => save({ on, start: Number(e.target.value), end })}
            className="h-8 w-auto py-0 text-[13px]"
            aria-label="Quiet hours start"
          >
            {TIMES.map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </Select>
          to
          <Select
            value={String(end)}
            onChange={(e) => save({ on, start, end: Number(e.target.value) })}
            className="h-8 w-auto py-0 text-[13px]"
            aria-label="Quiet hours end"
          >
            {TIMES.map((m) => (
              <option key={m} value={m}>
                {label(m)}
              </option>
            ))}
          </Select>
          <span>({savedZone})</span>
        </div>
      ) : null}
      {error ? <Alert variant="destructive">{error}</Alert> : null}
    </div>
  );
}
