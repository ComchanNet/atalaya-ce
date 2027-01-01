"use client";
import { RADIO_PRESETS } from "@atalaya/driver-meshcore";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { formErrors, type Form, type FormErrors } from "@/lib/device-setup";
import type { ObserverChoices, ReusableEdge } from "@/server/services/device-setup";
import type { StepProps } from "./device-step";

/** "910.525 MHz, 62.5 kHz, SF7, CR5", or nothing until it is chosen. */
export function radioText(form: Form): string {
  const r = form.preset === "own" ? form.own : RADIO_PRESETS.find((p) => p.id === form.preset);
  return r?.freqMHz ? `${r.freqMHz} MHz, ${r.bwKHz} kHz, SF${r.sf}, CR${r.cr}` : "";
}

/** The network, also for another try when the device did not join it. */
export function WifiFields({
  form,
  errors,
  onEdit,
}: {
  form: Form;
  errors: FormErrors;
  onEdit: (form: Partial<Form>) => void;
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Network" htmlFor="wifi-ssid" hint={errors.ssid}>
        <Input
          id="wifi-ssid"
          value={form.ssid}
          onChange={(e) => onEdit({ ssid: e.target.value })}
          aria-invalid={!!errors.ssid}
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Field label="Password" htmlFor="wifi-password" hint={errors.password ?? "Empty for an open network."}>
        <Input
          id="wifi-password"
          type="password"
          value={form.password}
          onChange={(e) => onEdit({ password: e.target.value })}
          aria-invalid={!!errors.password}
          // It is not this site's: "off" alone has browsers offer to save it as such.
          autoComplete="new-password"
        />
      </Field>
    </div>
  );
}

const OWN = [
  ["freqMHz", "Frequency, MHz"],
  ["bwKHz", "Bandwidth, kHz"],
  ["sf", "Spreading factor"],
  ["cr", "Coding rate"],
] as const;

export function SettingsStep({
  w,
  dispatch,
  edges,
  choices,
}: StepProps & { edges: ReusableEdge[]; choices: ObserverChoices }) {
  const { form } = w;
  // What is missing is said once they want to go on, and then as they type.
  const [tried, setTried] = useState(false);
  const errors = tried ? formErrors(w) : {};
  const edit = (change: Partial<Form>) => dispatch({ type: "edit", form: change });
  const root = useRef<HTMLFormElement>(null);
  const edge = edges.find((e) => e.id === form.edgeId);
  // Services picked from the menu stay listed when they are unchecked.
  const [added, setAdded] = useState(form.services);
  const flip = (list: string[], item: string) =>
    list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

  const listed = [
    ...choices.brokers.map((b) => ({
      ...b,
      on: form.brokerIds.includes(b.id),
      turn: () => edit({ brokerIds: flip(form.brokerIds, b.id) }),
    })),
    ...choices.services
      .filter((s) => added.includes(s.name))
      .map((s) => ({
        id: s.name,
        name: s.name,
        host: `${s.host}${s.plain ? " (not encrypted)" : ""}`,
        on: form.services.includes(s.name),
        turn: () => edit({ services: flip(form.services, s.name) }),
      })),
  ];
  const more = choices.services.filter((s) => !added.includes(s.name));

  return (
    <form
      ref={root}
      // Its fields have no names: sent before the page runs, it holds nothing.
      method="post"
      noValidate
      className="grid grid-cols-[minmax(0,1fr)] gap-5"
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (!Object.keys(formErrors(w)).length) return dispatch({ type: "next" });
        // Once the page marks them.
        requestAnimationFrame(() => root.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      }}
    >
      <Card>
        <CardHeader>
          <CardTitle tabIndex={-1} className="outline-none">
            Wi-Fi
          </CardTitle>
          <CardDescription>
            2.4 GHz only. The password goes from this page to the device over the cable. Atalaya’s server
            never gets it.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <WifiFields form={form} errors={errors} onEdit={edit} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Radio</CardTitle>
          <CardDescription>Must match the repeaters near you, and what your country allows.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name on the mesh" htmlFor="device-name" hint={errors.name}>
              <Input
                id="device-name"
                value={form.name}
                onChange={(e) => edit({ name: e.target.value })}
                aria-invalid={!!errors.name}
                autoComplete="off"
              />
            </Field>
            <Field label="Frequency and modulation" htmlFor="device-radio" hint={errors.preset}>
              <Select
                id="device-radio"
                value={form.preset}
                onChange={(e) => edit({ preset: e.target.value })}
                aria-invalid={!!errors.preset}
              >
                <option value="" disabled>
                  Choose
                </option>
                {RADIO_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}, {p.freqMHz} MHz, SF{p.sf}
                  </option>
                ))}
                <option value="own">Enter my own</option>
              </Select>
            </Field>
          </div>
          {form.preset === "own" ? (
            <div className="grid gap-2">
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                {OWN.map(([key, label]) => (
                  <Field key={key} label={label} htmlFor={`own-${key}`}>
                    <Input
                      id={`own-${key}`}
                      inputMode="decimal"
                      value={form.own[key]}
                      onChange={(e) => edit({ own: { ...form.own, [key]: e.target.value } })}
                      aria-invalid={!!errors.own}
                      autoComplete="off"
                    />
                  </Field>
                ))}
              </div>
              {errors.own ? <p className="text-xs text-muted-foreground">{errors.own}</p> : null}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <div className="flex items-start justify-between gap-4 p-5">
          <div className="grid gap-1">
            <h2 className="font-display text-base font-semibold">
              <label htmlFor="observer">MQTT observer</label>
            </h2>
            <p className="text-[13px] text-muted-foreground">
              Publishes the packets this radio hears to the brokers you choose.
            </p>
          </div>
          <Switch id="observer" on={form.observer} onChange={(observer) => edit({ observer })} />
        </div>
        {form.observer ? (
          <CardContent className="grid gap-4">
            <div className="sm:max-w-60">
              <Field
                label="Region"
                htmlFor="observer-region"
                hint={errors.region ?? "The nearest airport’s three-letter code."}
              >
                <Input
                  id="observer-region"
                  value={form.region}
                  onChange={(e) => edit({ region: e.target.value })}
                  maxLength={3}
                  className="uppercase"
                  aria-invalid={!!errors.region}
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
            </div>
            <fieldset className="grid min-w-0 gap-2">
              <legend className="mb-1.5 text-[13px] font-medium">Brokers</legend>
              {errors.brokers ? <p className="text-xs text-destructive-fg">{errors.brokers}</p> : null}
              {listed.map((b) => (
                <label key={b.id} className="flex items-start gap-2.5 text-sm">
                  <input
                    type="checkbox"
                    checked={b.on}
                    onChange={b.turn}
                    className="mt-0.5 size-4 shrink-0 accent-primary"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {b.name} <span className="text-[13px] text-muted-foreground">{b.host}</span>
                  </span>
                </label>
              ))}
              {more.length ? (
                <div className="mt-1 sm:max-w-96">
                  <Field
                    label="Add a known service"
                    htmlFor="observer-service"
                    hint="It becomes one of your MQTT brokers."
                  >
                    <Select
                      id="observer-service"
                      value=""
                      onChange={(e) => {
                        setAdded((list) => [...list, e.target.value]);
                        edit({ services: [...form.services, e.target.value] });
                      }}
                      aria-invalid={!!errors.brokers}
                    >
                      <option value="">Choose</option>
                      {more.map((s) => (
                        <option key={s.name} value={s.name}>
                          {s.name}, {s.host}
                          {s.plain ? " (not encrypted)" : ""}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
              ) : null}
            </fieldset>
          </CardContent>
        ) : null}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Atalaya</CardTitle>
          <CardDescription>
            {edge
              ? `The current key of ${edge.name} stops working once the firmware is on. The new one is written to the device for you.`
              : "The API key is made once the firmware is on, and written to the device for you. There is nothing to copy."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Field label="Edge" htmlFor="device-edge">
            <Select
              id="device-edge"
              value={form.edgeId ?? ""}
              onChange={(e) => edit({ edgeId: e.target.value || null })}
            >
              <option value="">New edge, named after the radio</option>
              {edges.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name} (gets a new key)
                </option>
              ))}
            </Select>
          </Field>
        </CardContent>
      </Card>

      <div className="flex flex-wrap gap-2">
        <Button type="submit">Continue</Button>
        <Button type="button" variant="outline" onClick={() => dispatch({ type: "back" })}>
          Back
        </Button>
      </div>
    </form>
  );
}
