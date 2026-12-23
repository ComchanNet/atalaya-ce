"use client";
import { Check } from "lucide-react";
import { useOptimistic } from "react";
import { formatMeasure, type UnitSystem } from "@/lib/units";
import { useSave } from "@/lib/use-save";
import { cn } from "@/lib/utils";
import { setUnitsAction } from "./actions";

const OPTIONS: { value: UnitSystem; label: string }[] = [
  { value: "metric", label: "Metric" },
  { value: "imperial", label: "Imperial" },
];

/** A typical board temperature, shown in each system so the choice is concrete. */
const SAMPLE_C = 21.5;

export function UnitsPicker({ current }: { current: UnitSystem }) {
  const [units, setOptimistic] = useOptimistic(current);
  const { pending, error, save } = useSave();

  const choose = (value: UnitSystem) => {
    if (value === units) return;
    save(
      () => setOptimistic(value),
      () => setUnitsAction(value),
    );
  };

  return (
    <div role="radiogroup" aria-label="Units" aria-busy={pending} className="grid gap-3 sm:grid-cols-2">
      {OPTIONS.map((o) => {
        const selected = units === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => choose(o.value)}
            className={cn(
              "flex items-center justify-between gap-3 rounded-2xl border bg-card px-3.5 py-3 text-left transition-colors",
              selected ? "border-primary ring-2 ring-primary/25" : "border-border hover:border-primary-line",
            )}
          >
            <span className="grid gap-0.5">
              <span className="text-sm font-semibold">{o.label}</span>
              <span className="text-xs text-muted-foreground">
                Temperature{" "}
                <span className="tabular-nums">{formatMeasure("temperature", SAMPLE_C, o.value)}</span>
              </span>
            </span>
            <span
              aria-hidden
              className={cn(
                "grid size-5 shrink-0 place-items-center rounded-full border",
                selected ? "border-primary bg-primary text-primary-foreground" : "border-input",
              )}
            >
              {selected ? <Check className="size-3" strokeWidth={3} /> : null}
            </span>
          </button>
        );
      })}
      {error ? (
        <p role="alert" className="text-xs text-destructive-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
