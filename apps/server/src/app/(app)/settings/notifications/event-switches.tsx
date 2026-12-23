"use client";
import { useOptimistic } from "react";
import { Alert } from "@/components/ui/alert";
import { useSave } from "@/lib/use-save";
import { cn } from "@/lib/utils";
import { Select } from "@/components/ui/input";
import { setNotificationChannelAction, setUnreachableHoursAction } from "./actions";

export interface EventRow {
  event: string;
  label: string;
  description: string;
  email: boolean;
  push: boolean;
  /** For "A repeater stops answering": the hours without an answer before it is sent. */
  unreachableHours?: number;
}

const hoursLabel = (h: number) => (h % 24 === 0 && h >= 72 ? `${h / 24} days` : `${h} hours`);

function Switch({ on, label, onChange }: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className={cn(
        "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors",
        on ? "bg-primary" : "bg-input",
      )}
    >
      <span
        className={cn(
          "inline-block size-5 rounded-full bg-white shadow transition-transform",
          on ? "translate-x-[22px]" : "translate-x-0.5",
        )}
      />
    </button>
  );
}

/** One row per event, with a switch per channel. Each change is saved at once. */
export function EventSwitches({
  rows,
  hourChoices,
  push,
}: {
  rows: EventRow[];
  hourChoices: readonly number[];
  /** Whether push is set up on this server; without it only email is shown. */
  push: boolean;
}) {
  const [shown, setShown] = useOptimistic(
    rows,
    (state, change: { event: string; email?: boolean; push?: boolean; unreachableHours?: number }) =>
      state.map((r) => (r.event === change.event ? { ...r, ...change } : r)),
  );
  const { pending, error, save } = useSave();

  const toggle = (event: string, channel: "email" | "push", on: boolean) =>
    save(
      () => setShown({ event, [channel]: on }),
      () => setNotificationChannelAction(event, channel, on),
    );

  const setHours = (event: string, unreachableHours: number) =>
    save(
      () => setShown({ event, unreachableHours }),
      () => setUnreachableHoursAction(unreachableHours),
    );

  return (
    <div aria-busy={pending} className="grid">
      {error ? (
        <Alert variant="destructive" className="mb-3">
          {error}
        </Alert>
      ) : null}
      <div className="flex items-center justify-end gap-4 border-b border-border-soft pb-2 text-xs font-medium text-muted-foreground">
        <span className="w-11 text-center">Email</span>
        {push ? <span className="w-11 text-center">Push</span> : null}
      </div>
      {shown.map((r) => (
        <div
          key={r.event}
          className="flex items-center gap-4 border-b border-border-soft py-3.5 last:border-0"
        >
          <span className="grid min-w-0 flex-1 gap-0.5">
            <span className="text-sm font-semibold">{r.label}</span>
            <span className="text-[13px] text-muted-foreground">{r.description}</span>
            {r.unreachableHours !== undefined ? (
              <label className="mt-1.5 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
                After
                <Select
                  value={String(r.unreachableHours)}
                  onChange={(e) => setHours(r.event, Number(e.target.value))}
                  className="h-8 w-auto py-0 text-[13px]"
                  aria-label="Hours without an answer"
                >
                  {hourChoices.map((h) => (
                    <option key={h} value={h}>
                      {hoursLabel(h)}
                    </option>
                  ))}
                </Select>
                without an answer
              </label>
            ) : null}
          </span>
          <Switch on={r.email} label={`Email: ${r.label}`} onChange={(on) => toggle(r.event, "email", on)} />
          {push ? (
            <Switch on={r.push} label={`Push: ${r.label}`} onChange={(on) => toggle(r.event, "push", on)} />
          ) : null}
        </div>
      ))}
    </div>
  );
}
