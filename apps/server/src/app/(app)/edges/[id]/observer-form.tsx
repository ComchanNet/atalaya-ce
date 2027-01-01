"use client";
import Link from "next/link";
import { startTransition, useActionState, useState, type ReactNode } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { ActionState } from "@/server/errors";
import { setObserverAction } from "../../settings/brokers/actions";

export interface ObserverBrokerChoice {
  id: string;
  name: string;
  host: string;
}

/** A known MQTT service the user has no broker for yet. */
export interface ObserverServiceChoice {
  name: string;
  host: string;
  /** Not encrypted. */
  plain: boolean;
}

export interface ObserverState {
  brokerId: string;
  state: string;
  error?: string;
  published?: number;
}

/** What was changed and not saved yet. */
interface Edits {
  region?: string;
  brokers?: Record<string, boolean>;
  service?: string;
}

/**
 * Makes the radio an MQTT observer: the region it reports, and which of the owner's brokers it
 * publishes to, or a known service, which then becomes one of them. The edge reports each broker's
 * state back, shown under its name. Laid out like Device Settings, but no wider than it needs.
 */
export function ObserverForm({
  radioId,
  region,
  chosen,
  brokers,
  services,
  status,
  edgeTooOld,
  note,
}: {
  radioId: string;
  region: string | null;
  chosen: string[];
  brokers: ObserverBrokerChoice[];
  services: ObserverServiceChoice[];
  status: ObserverState[];
  edgeTooOld: boolean;
  /** What else to know about this radio's brokers. */
  note?: string;
}) {
  const [edits, setEdits] = useState<Edits>({});
  const [state, action, pending] = useActionState(async (prev: ActionState, data: FormData) => {
    const result = await setObserverAction(prev, data);
    // A refused change stays in the form.
    if (result?.ok) startTransition(() => setEdits({}));
    return result;
  }, null);

  const isOn = (id: string) => edits.brokers?.[id] ?? chosen.includes(id);
  const changedBrokers = brokers.filter((b) => isOn(b.id) !== chosen.includes(b.id));
  const typed = edits.region ?? region ?? "";
  const regionChanged = typed.trim().toUpperCase() !== (region ?? "");
  const service = edits.service ?? "";
  const changes = changedBrokers.length + (regionChanged ? 1 : 0) + (service ? 1 : 0);

  const send = (off: boolean) => {
    const on = brokers.filter((b) => isOn(b.id));
    const data = new FormData();
    data.set("radioId", radioId);
    // With its last broker switched off, a radio publishes nothing.
    if (off || (region && !on.length && !service)) data.set("off", "1");
    else {
      data.set("region", typed);
      data.set("service", service);
      for (const b of on) data.append("brokerId", b.id);
    }
    startTransition(() => action(data));
  };

  const [regionId, serviceId] = [`obs-region-${radioId}`, `obs-service-${radioId}`];
  return (
    <form
      method="post"
      onSubmit={(e) => {
        e.preventDefault();
        if (changes && !pending) send(false);
      }}
      className="grid w-full max-w-2xl grid-cols-[minmax(0,1fr)] gap-4"
    >
      {state && !(state.ok && changes) ? (
        <Alert variant={state.ok ? "success" : "destructive"}>{state.message}</Alert>
      ) : null}
      {edgeTooOld && region ? (
        <Alert variant="info">Update this edge to publish: its version has no observers.</Alert>
      ) : null}
      <fieldset className="min-w-0 rounded-[20px] border border-border bg-card px-5 pb-3 pt-1 max-sm:px-4">
        <legend className="px-1 font-display text-base font-semibold">Observer</legend>
        <div className="divide-y divide-border-soft">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5">
            <div className="min-w-0 flex-1 basis-60 text-sm">
              <p className="font-medium">
                {region ? `Publishing as ${region}` : "Off: this radio publishes nothing."}
              </p>
              <p className="text-xs text-muted-foreground">
                Sends what this radio hears to MQTT services that map the mesh.{note ? ` ${note}` : ""}
              </p>
            </div>
            {region ? (
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => send(true)}>
                Turn off
              </Button>
            ) : null}
          </div>
          <Row
            id={regionId}
            label="Region"
            help="The IATA code of the nearest airport, such as AUS."
            changed={regionChanged}
          >
            <Input
              id={regionId}
              value={typed}
              onChange={(e) => setEdits((x) => ({ ...x, region: e.target.value }))}
              maxLength={4}
              className="uppercase"
              spellCheck={false}
              autoComplete="off"
            />
          </Row>
          {brokers.map((b) => {
            const id = `obs-broker-${radioId}-${b.id}`;
            const s = region && chosen.includes(b.id) ? status.find((x) => x.brokerId === b.id) : undefined;
            return (
              <Row
                key={b.id}
                id={id}
                label={b.name}
                help={b.host}
                changed={changedBrokers.includes(b)}
                extra={s ? <BrokerState status={s} /> : null}
                inline
              >
                <Switch
                  id={id}
                  on={isOn(b.id)}
                  onChange={(on) => setEdits((x) => ({ ...x, brokers: { ...x.brokers, [b.id]: on } }))}
                />
              </Row>
            );
          })}
          <Row
            id={services.length ? serviceId : undefined}
            label="Add a known service"
            help={
              <>
                It becomes one of your{" "}
                <Link href="/settings/brokers" className="text-foreground underline underline-offset-2">
                  MQTT brokers
                </Link>
                . Add your own there, and services that give you a login of your own.
              </>
            }
            changed={!!service}
          >
            {services.length ? (
              <Select
                id={serviceId}
                value={service}
                onChange={(e) => setEdits((x) => ({ ...x, service: e.target.value }))}
              >
                <option value="">None</option>
                {services.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name} · {s.host}
                    {s.plain ? " (not encrypted)" : ""}
                  </option>
                ))}
              </Select>
            ) : (
              <span className="text-sm text-muted-foreground">You have them all</span>
            )}
          </Row>
        </div>
      </fieldset>
      <div className="sticky bottom-3 flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-border bg-card px-5 py-3 shadow-sm">
        <p className="text-[13px] text-muted-foreground">
          {changes
            ? `${changes} unsaved change${changes === 1 ? "" : "s"}.`
            : "Changes apply without a restart."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => setEdits({})}
            disabled={!Object.keys(edits).length || pending}
          >
            Discard
          </Button>
          <Button type="submit" disabled={!changes || pending}>
            {pending ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </div>
    </form>
  );
}

/** A field as in Device Settings: its name and help on the left, its control on the right. */
function Row({
  id,
  label,
  help,
  extra,
  changed,
  inline = false,
  children,
}: {
  id: string | undefined;
  label: string;
  help: ReactNode;
  extra?: ReactNode;
  changed: boolean;
  /** The control stays beside the name on a phone too: it is small. */
  inline?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={
        inline
          ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 py-2.5"
          : "grid grid-cols-[minmax(0,1fr)] gap-x-4 gap-y-1.5 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,240px)] sm:items-center"
      }
    >
      <div className="min-w-0 text-sm">
        <label htmlFor={id} className="font-medium [overflow-wrap:anywhere]">
          {label}
        </label>
        {changed ? (
          <Badge variant="primary" dot={false} className="ml-2 align-middle">
            Changed
          </Badge>
        ) : null}
        <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">{help}</span>
        {extra}
      </div>
      <div className="sm:text-right">{children}</div>
    </div>
  );
}

function BrokerState({ status: s }: { status: ObserverState }) {
  if (s.state === "error")
    return (
      <span className="block text-xs text-destructive-fg [overflow-wrap:anywhere]">
        Not connected{s.error ? `: ${s.error}` : ""}
      </span>
    );
  return (
    <span
      className={
        s.state === "connected" ? "block text-xs text-success-fg" : "block text-xs text-muted-foreground"
      }
    >
      {s.state === "connected" ? "Connected" : s.state === "connecting" ? "Connecting…" : s.state}
      {s.state === "connected" && s.published ? ` · ${s.published} sent` : ""}
    </span>
  );
}
