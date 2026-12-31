"use client";
import { useActionState, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import type { ActionState } from "@/server/errors";
import { setRadioConnectionAction } from "../actions";
import { TransportFields, type Port } from "./transport-fields";

/** Changes how the edge reaches a radio it has: its address changed, or it is on another port. */
export function ConnectionForm({
  radioId,
  now,
  ports,
  open,
}: {
  radioId: string;
  now: { kind: "usb"; path: string } | { kind: "tcp"; host: string; port: number };
  ports: Port[];
  /** The edge cannot reach the radio: this may be why. */
  open: boolean;
}) {
  const [kind, setKind] = useState<"usb" | "tcp">(now.kind);
  const [state, action, pending] = useActionState(async (_prev: unknown, formData: FormData) => {
    const text = (name: string) => String(formData.get(name) ?? "");
    const typed =
      formData.get("transport") === "tcp"
        ? { host: text("host"), port: Number(text("port")) }
        : { path: text("path") };
    return { result: await setRadioConnectionAction(formData), typed };
  }, null);
  const result: ActionState = state?.result ?? null;
  const prefix = `connection-${radioId}-`;
  return (
    <details open={open} className="text-[13px]">
      <summary className="cursor-pointer font-medium">Change the connection</summary>
      <form action={action} className="mt-3 grid max-w-2xl gap-4">
        <input type="hidden" name="radioId" value={radioId} />
        <p className="text-muted-foreground">
          Use this when the radio&apos;s address or port has changed. It keeps its repeaters and settings, and
          the edge uses it only if it is the same radio.
        </p>
        <Field label="Reached over" htmlFor={`${prefix}transport`}>
          <Select
            id={`${prefix}transport`}
            name="transport"
            value={kind}
            onChange={(e) => setKind(e.target.value as typeof kind)}
          >
            <option value="usb">USB serial</option>
            <option value="tcp">TCP (Wi-Fi)</option>
          </Select>
        </Field>
        <TransportFields
          kind={kind}
          ports={ports}
          errors={result?.fieldErrors ?? {}}
          prefix={prefix}
          // What was typed stays when it is refused.
          now={result?.ok === false ? { ...now, ...state!.typed } : now}
        />
        <div>
          <Button type="submit" size="sm" variant="outline" disabled={pending}>
            {pending ? "Saving…" : "Save connection"}
          </Button>
        </div>
        {result?.message ? (
          <Alert variant={result.ok ? "success" : "destructive"}>{result.message}</Alert>
        ) : null}
      </form>
    </details>
  );
}
