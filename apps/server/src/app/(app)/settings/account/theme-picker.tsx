"use client";
import { Check } from "lucide-react";
import { useOptimistic } from "react";
import { attempt } from "@/lib/attempt";
import { useSave } from "@/lib/use-save";
import { cn } from "@/lib/utils";
import type { ThemePreference } from "@/server/theme";
import { setThemeAction } from "./actions";

const OPTIONS: { value: ThemePreference; label: string; hint: string }[] = [
  { value: "light", label: "Light", hint: "Always light" },
  { value: "dark", label: "Dark", hint: "Always dark" },
  { value: "system", label: "Match system", hint: "Follows this device's setting" },
];

/** A miniature of the app in light or dark colors; `system` shows both halves. */
function Preview({ value }: { value: ThemePreference }) {
  const pane = (scheme: "light" | "dark", extra?: string) => (
    <div
      className={cn(
        "grid grid-cols-[22px_1fr] gap-1.5 bg-background p-2",
        // Classes, not an inline style: the CSS build rewrites light-dark() into variables that only
        // color-scheme rules in the stylesheet switch.
        scheme === "dark" ? "scheme-dark" : "scheme-light",
        extra,
      )}
    >
      <div className="grid content-start gap-1 rounded-md bg-surface p-1">
        <span className="h-1.5 rounded-full bg-primary" />
        <span className="h-1.5 rounded-full bg-control" />
        <span className="h-1.5 rounded-full bg-control" />
      </div>
      <div className="grid content-start gap-1.5 rounded-md border border-border bg-card p-1.5">
        <span className="h-2 w-3/5 rounded-full bg-foreground" />
        <span className="h-1.5 w-4/5 rounded-full bg-muted-foreground/60" />
        <span className="h-1.5 w-2/5 rounded-full bg-success" />
      </div>
    </div>
  );
  if (value === "system")
    return (
      <div className="grid h-[76px] grid-cols-2 overflow-hidden rounded-xl border border-border">
        {pane("light")}
        {pane("dark")}
      </div>
    );
  return (
    <div className="h-[76px] overflow-hidden rounded-xl border border-border [&>div]:h-full">
      {pane(value)}
    </div>
  );
}

export function ThemePicker({ current }: { current: ThemePreference }) {
  const [theme, setOptimistic] = useOptimistic(current);
  const { pending, error, save } = useSave();

  const choose = (value: ThemePreference) => {
    if (value === theme) return;
    save(
      () => {
        setOptimistic(value);
        // Show it at once; the server re-renders <html> with the saved choice.
        document.documentElement.dataset.theme = value;
      },
      async () => {
        const r = await attempt(() => setThemeAction(value));
        if (!r.ok) document.documentElement.dataset.theme = current;
        return r;
      },
    );
  };

  return (
    <div role="radiogroup" aria-label="Theme" aria-busy={pending} className="grid gap-3 sm:grid-cols-3">
      {OPTIONS.map((o) => {
        const selected = theme === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={selected}
            onClick={() => choose(o.value)}
            className={cn(
              "grid gap-2.5 rounded-2xl border bg-card p-2.5 text-left transition-colors",
              selected ? "border-primary ring-2 ring-primary/25" : "border-border hover:border-primary-line",
            )}
          >
            <Preview value={o.value} />
            <span className="flex items-center justify-between gap-2 px-1">
              <span className="grid gap-0.5">
                <span className="text-sm font-semibold">{o.label}</span>
                <span className="text-xs text-muted-foreground">{o.hint}</span>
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
