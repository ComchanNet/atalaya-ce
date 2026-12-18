"use client";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import type { ActionState } from "@/server/errors";
import { createRadioAction } from "../actions";

type Port = { path: string; byId?: string; manufacturer?: string; product?: string };

export function AddRadioForm({
  edgeId,
  ports,
  allowSimulated,
  radioCount,
  testing,
}: {
  edgeId: string;
  ports: Port[];
  allowSimulated: boolean;
  radioCount: number;
  /** A radio of this edge is being tested. */
  testing: boolean;
}) {
  const [transport, setTransport] = useState<"usb" | "tcp" | "simulated">(
    allowSimulated && ports.length === 0 ? "simulated" : "usb",
  );
  const [formKey, setFormKey] = useState(0);
  const [state, action, pending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const r = await createRadioAction(prev, fd);
    if (r?.ok) setFormKey((k) => k + 1);
    return r;
  }, null);
  const err = state?.fieldErrors ?? {};

  return (
    <form key={`${formKey}-${radioCount}`} action={action} className="grid gap-4">
      <input type="hidden" name="edgeId" value={edgeId} />
      {/* "Testing it now" only while a test runs: the radio's row then shows how it went. */}
      {state?.message && (!state.ok || testing) ? (
        <Alert variant={state.ok ? "success" : "destructive"}>{state.message}</Alert>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Name" htmlFor="radio-name" hint={err.name}>
          <Input id="radio-name" name="name" required maxLength={64} aria-invalid={!!err.name} />
        </Field>
        <Field label="Technology" htmlFor="technology">
          <Select id="technology" name="technology" defaultValue="meshcore">
            <option value="meshcore">MeshCore companion</option>
          </Select>
        </Field>
        <Field label="Connection" htmlFor="transport" hint={err.transport ?? err.kind}>
          <Select
            id="transport"
            name="transport"
            value={transport}
            onChange={(e) => setTransport(e.target.value as typeof transport)}
          >
            <option value="usb">USB serial</option>
            <option value="tcp">TCP (Wi-Fi)</option>
            {allowSimulated ? <option value="simulated">Simulated (development)</option> : null}
          </Select>
        </Field>
      </div>
      {transport === "usb" ? (
        <Field
          label="Serial port"
          htmlFor="path"
          hint={
            err.path ??
            (ports.length
              ? "Ports the edge can see. Stable /dev/serial/by-id names are preferred."
              : "The edge reports no USB serial ports. Enter a path or plug the radio in.")
          }
        >
          {ports.length ? (
            <Select id="path" name="path" aria-invalid={!!err.path}>
              {ports.map((p) => (
                <option key={p.path} value={p.byId ?? p.path}>
                  {(p.byId ?? p.path) +
                    (p.product || p.manufacturer ? ` — ${p.product ?? p.manufacturer}` : "")}
                </option>
              ))}
            </Select>
          ) : (
            <Input id="path" name="path" placeholder="/dev/ttyACM0" required aria-invalid={!!err.path} />
          )}
        </Field>
      ) : null}
      {transport === "tcp" ? (
        <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
          <Field label="Host" htmlFor="host" hint={err.host}>
            <Input id="host" name="host" placeholder="192.168.1.50" required aria-invalid={!!err.host} />
          </Field>
          <Field label="Port" htmlFor="port" hint={err.port}>
            <Input
              id="port"
              name="port"
              type="number"
              defaultValue={5000}
              min={1}
              max={65535}
              required
              aria-invalid={!!err.port}
            />
          </Field>
        </div>
      ) : null}
      {transport === "simulated" ? (
        <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
          <Field
            label="Seed"
            htmlFor="seed"
            hint={err.seed ?? "The same seed always gives the same radio identity."}
          >
            <Input
              id="seed"
              name="seed"
              defaultValue={`sim-${edgeId.slice(0, 4)}-${radioCount + 1}`}
              required
            />
          </Field>
          <Field label="Repeaters" htmlFor="repeaters">
            <Input id="repeaters" name="repeaters" type="number" defaultValue={3} min={0} max={50} />
          </Field>
        </div>
      ) : null}
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Adding…" : "Add and test"}
        </Button>
      </div>
    </form>
  );
}
