"use client";
import Link from "next/link";
import { startTransition, useActionState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ActionState } from "@/server/errors";
import { setObserverAction } from "../../settings/brokers/actions";

export interface ObserverBrokerChoice {
  id: string;
  name: string;
}

export interface ObserverState {
  brokerId: string;
  state: string;
  error?: string;
  published?: number;
}

const STATE_WORDS: Record<string, string> = {
  connecting: "connecting…",
  connected: "connected",
  error: "not connected",
};

/**
 * Makes the radio an MQTT observer: the region it reports, and which of the owner's brokers it
 * publishes to. The edge reports each broker's state back, shown under its name.
 */
export function ObserverForm({
  radioId,
  region,
  chosen,
  brokers,
  status,
  edgeTooOld,
}: {
  radioId: string;
  region: string | null;
  chosen: string[];
  brokers: ObserverBrokerChoice[];
  status: ObserverState[];
  edgeTooOld: boolean;
}) {
  const [state, action, pending] = useActionState(setObserverAction, null as ActionState);
  if (!brokers.length && !region)
    return (
      <p className="text-xs text-muted-foreground">
        To publish what this radio hears to MQTT services such as CoreScope, add a broker in{" "}
        <Link href="/settings/brokers" className="text-foreground underline underline-offset-2">
          MQTT brokers
        </Link>
        .
      </p>
    );
  return (
    <form
      method="post"
      // Submitted by hand, so a refused region does not clear the form.
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget, (e.nativeEvent as SubmitEvent).submitter);
        startTransition(() => action(data));
      }}
      className="grid gap-2"
    >
      <input type="hidden" name="radioId" value={radioId} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-medium">Observer</span>
        <span className="text-xs text-muted-foreground">
          {region ? `Publishing as ${region}` : "Off: this radio publishes nothing."}
        </span>
      </div>
      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <label className="grid gap-1 text-xs text-muted-foreground" htmlFor={`obs-region-${radioId}`}>
          Region (airport code)
          <Input
            id={`obs-region-${radioId}`}
            name="region"
            defaultValue={region ?? ""}
            key={region ?? ""}
            placeholder="AUS"
            maxLength={4}
            className="h-8 w-24 uppercase"
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <fieldset className="flex flex-wrap gap-x-4 gap-y-1.5">
          <legend className="sr-only">Brokers</legend>
          {brokers.map((b) => {
            const s = status.find((x) => x.brokerId === b.id);
            return (
              <label key={b.id} className="flex items-center gap-1.5 text-[13px]">
                <input type="checkbox" name="brokerId" value={b.id} defaultChecked={chosen.includes(b.id)} />
                {b.name}
                {s && region ? (
                  <span
                    className={
                      s.state === "connected"
                        ? "text-xs text-success-fg"
                        : s.state === "error"
                          ? "text-xs text-destructive-fg"
                          : "text-xs text-muted-foreground"
                    }
                  >
                    · {STATE_WORDS[s.state] ?? s.state}
                    {s.state === "connected" && s.published ? `, ${s.published} sent` : ""}
                  </span>
                ) : null}
              </label>
            );
          })}
        </fieldset>
        <div className="flex gap-2">
          <Button type="submit" size="sm" variant="outline" disabled={pending}>
            {pending ? "Saving…" : "Save"}
          </Button>
          {region ? (
            <Button type="submit" size="sm" variant="ghost" name="off" value="1" disabled={pending}>
              Turn off
            </Button>
          ) : null}
        </div>
      </div>
      {status
        .filter((s) => region && s.state === "error" && s.error)
        .map((s) => (
          <p key={s.brokerId} className="text-xs text-destructive-fg">
            {brokers.find((b) => b.id === s.brokerId)?.name ?? "A broker"}: {s.error}
          </p>
        ))}
      {edgeTooOld && region ? (
        <p className="text-xs text-warning-fg">Update this edge to publish: its version has no observers.</p>
      ) : null}
      {state ? (
        <p className={state.ok ? "text-xs text-success-fg" : "text-xs text-destructive-fg"}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
