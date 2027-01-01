"use client";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import type { ActionState } from "@/server/errors";
import { createRadioAction } from "../actions";
import { TransportFields, type Port } from "./transport-fields";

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
      <TransportFields kind={transport} ports={ports} errors={err} />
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
