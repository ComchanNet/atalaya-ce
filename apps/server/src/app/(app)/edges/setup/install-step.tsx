"use client";
import { Check } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formErrors, problemText, type Phase, type Wizard } from "@/lib/device-setup";
import { cn } from "@/lib/utils";
import type { StepProps } from "./device-step";
import { ProblemAlert } from "./problem-alert";
import { WifiFields } from "./settings-step";
import type { Device } from "./use-device";

/** How far along the whole is once the device is erased. */
const ERASED = 10;

/** What is done, and how far along the whole that is when it begins. */
const phases = (w: Wizard): { id: Phase; label: string; from: number }[] => [
  ...(w.keep ? [] : [{ id: "erasing" as const, label: "Erasing the device", from: 0 }]),
  { id: "writing", label: "Writing the firmware", from: w.keep ? 0 : ERASED },
  { id: "restarting", label: "Restarting the device", from: 60 },
  { id: "settings", label: "Applying your settings", from: 70 },
  { id: "wifi", label: `Joining ${w.form.ssid}`, from: 75 },
  { id: "atalaya", label: "Connecting to Atalaya", from: 88 },
  ...(w.form.observer ? [{ id: "observer" as const, label: "Turning on the observer", from: 96 }] : []),
];

export function InstallStep({ w, dispatch, device }: StepProps & { device: Device }) {
  const done = w.step === "done";
  const name = w.form.name.trim();
  const list = phases(w);
  const at = done ? list.length : list.findIndex((p) => p.id === w.phase);
  const writing = w.phase === "writing" && !done;
  // The chip does not say how far it is with this, so neither does the bar.
  const erasing = w.phase === "erasing" && !done;
  const from = list[at]?.from ?? 0;
  const total = done
    ? 100
    : erasing
      ? ERASED
      : writing
        ? Math.round(from + (w.percent / 100) * (60 - from))
        : from;
  const { problem } = w;
  const wifi = !done && problem?.kind === "no-wifi";
  return (
    <Card>
      <CardHeader>
        <CardTitle tabIndex={-1} className="outline-none [overflow-wrap:anywhere]">
          {done ? `${name} is online` : problem ? "The installation stopped" : `Installing on ${name}`}
        </CardTitle>
        <CardDescription>
          {done
            ? "You can unplug it and put it where it belongs. It needs only power and Wi-Fi."
            : problem
              ? "What you typed in is still here."
              : "Keep the cable in and this tab open."}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {problem ? (
          <ProblemAlert problem={problem} variant={done ? "warning" : "destructive"}>
            {done && problem.kind === "elsewhere" ? (
              <div>
                <Button type="button" disabled={device.busy === "moving"} onClick={device.moveHere}>
                  {device.busy === "moving" ? "Moving it…" : "Move it here"}
                </Button>
              </div>
            ) : null}
          </ProblemAlert>
        ) : null}
        {wifi ? (
          <WifiFields
            form={w.form}
            errors={formErrors(w)}
            onEdit={(form) => dispatch({ type: "edit", form })}
          />
        ) : null}
        {problem && !done ? (
          <div className="flex flex-wrap gap-2">
            {problemText(problem).again ? (
              <Button type="button" onClick={device.retry}>
                {w.written || !w.begun ? "Try again" : "Install again"}
              </Button>
            ) : null}
            {!w.begun ? (
              <Button type="button" variant="outline" onClick={() => dispatch({ type: "back" })}>
                Back
              </Button>
            ) : null}
          </div>
        ) : null}
        <ol className="grid gap-2" aria-label="What is done">
          {list.map((p, i) => {
            const now = i === at;
            return (
              <li
                key={p.id}
                aria-current={now ? "step" : undefined}
                className={cn(
                  "flex items-center gap-3 text-sm",
                  now ? "font-semibold" : i > at && "text-muted-foreground",
                )}
              >
                <span
                  className={cn(
                    "grid size-6 shrink-0 place-items-center rounded-full",
                    i < at ? "bg-success-bg text-success-fg" : now ? "bg-primary" : "bg-neutral-bg",
                  )}
                >
                  {i < at ? <Check className="size-3.5" aria-label="Done" /> : null}
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{p.label}</span>
                {now && (writing || erasing) ? (
                  <span className="text-[13px] font-normal text-muted-foreground">
                    {writing ? `${w.percent}%` : "up to a minute"}
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
        <div
          role="progressbar"
          aria-label="Installation"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={erasing ? undefined : total}
          className="h-2 overflow-hidden rounded-full bg-neutral-bg"
        >
          <div
            className={cn(
              "h-full rounded-full bg-primary transition-[width]",
              erasing && !problem && "animate-pulse motion-reduce:animate-none",
            )}
            style={{ width: `${total}%` }}
          />
        </div>
        <details className="min-w-0 text-[13px]">
          <summary className="cursor-pointer text-muted-foreground">What the device says</summary>
          <pre
            tabIndex={0}
            aria-label="What the device says"
            className="mt-2 max-h-64 overflow-auto rounded-xl bg-ink p-3 font-mono text-xs leading-relaxed text-[#e9e7f5]"
          >
            {w.log.join("\n") || "Nothing yet."}
          </pre>
        </details>
        {done ? (
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link href={`/edges/${w.edgeId}`}>Open {name}</Link>
            </Button>
            <Button type="button" variant="outline" onClick={device.another}>
              Set up another
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
