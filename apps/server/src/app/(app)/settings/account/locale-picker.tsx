"use client";
import { useOptimistic } from "react";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/input";
import { useSave } from "@/lib/use-save";
import { setLocaleAction } from "./actions";

const AUTO = "";

export interface LocaleOption {
  value: string;
  /** "English (United States) · 23 Dec 2026, 14:05 · 1,234.5" */
  label: string;
}

/** How dates and numbers are written: as the browser asks, or as the user picks. */
export function LocalePicker({
  current,
  detected,
  options,
}: {
  current: string | null;
  /** The sample for this browser's own choice. */
  detected: string;
  options: LocaleOption[];
}) {
  const [locale, setOptimistic] = useOptimistic(current ?? AUTO);
  const { pending, error, save } = useSave();
  return (
    <div className="grid max-w-md gap-1.5">
      <Label htmlFor="locale">Dates and numbers</Label>
      <Select
        id="locale"
        value={locale}
        aria-busy={pending}
        onChange={(e) => {
          const value = e.target.value;
          save(
            () => setOptimistic(value),
            () => setLocaleAction(value),
          );
        }}
      >
        <option value={AUTO}>Automatic: this browser&apos;s ({detected})</option>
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
