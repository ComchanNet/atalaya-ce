"use client";
import { startTransition, useActionState, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import type { ActionState } from "@/server/errors";
import type { BrokerView } from "@/server/services/brokers";
import { saveBrokerAction } from "./actions";

const AUTH_HINT = {
  none: "The broker takes anyone.",
  password: "A username and password the broker gave you.",
  token:
    "A MeshCore auth token, signed by each radio's own key on the radio, so no secret is stored. Brokers such as meshcore-mqtt-broker (used by CoreScope) take these.",
} as const;

/** Adds a broker, or changes one. The stored password is never shown: blank keeps it. */
export function BrokerForm({ broker }: { broker?: BrokerView }) {
  const form = useRef<HTMLFormElement>(null);
  const [auth, setAuth] = useState<BrokerView["auth"]>(broker?.auth ?? "token");
  const [state, action, pending] = useActionState(async (prev: ActionState, data: FormData) => {
    const result = await saveBrokerAction(prev, data);
    // A new broker's form starts over; a changed one keeps what was entered, except the password.
    if (result?.ok && !broker) {
      form.current?.reset();
      setAuth("token");
    }
    const password = form.current?.querySelector<HTMLInputElement>("input[name=password]");
    if (result?.ok && password) password.value = "";
    return result;
  }, null);
  const p = broker ? `b-${broker.id}` : "new-broker";
  return (
    <form
      method="post"
      ref={form}
      // Submitted by hand: a form action would clear the fields, also when the broker refuses them.
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        startTransition(() => action(data));
      }}
      className="grid gap-4"
    >
      {broker ? <input type="hidden" name="brokerId" value={broker.id} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor={`${p}-name`}>
          <Input
            id={`${p}-name`}
            name="name"
            required
            maxLength={80}
            defaultValue={broker?.name}
            placeholder="CoreScope"
          />
        </Field>
        <Field
          label="Address"
          htmlFor={`${p}-url`}
          hint="wss:// or ws:// for MQTT over WebSocket, mqtts:// or mqtt:// for plain MQTT."
        >
          <Input
            id={`${p}-url`}
            name="url"
            required
            maxLength={512}
            defaultValue={broker?.url}
            placeholder="wss://mqtt.example.org/mqtt"
            spellCheck={false}
            autoComplete="off"
          />
        </Field>
      </div>
      <Field label="Login" htmlFor={`${p}-auth`} hint={AUTH_HINT[auth]}>
        <Select
          id={`${p}-auth`}
          name="auth"
          value={auth}
          onChange={(e) => setAuth(e.target.value as BrokerView["auth"])}
          className="sm:max-w-xs"
        >
          <option value="token">MeshCore auth token</option>
          <option value="password">Username and password</option>
          <option value="none">None</option>
        </Select>
      </Field>
      {auth === "password" ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Username" htmlFor={`${p}-user`}>
            <Input
              id={`${p}-user`}
              name="username"
              required
              maxLength={128}
              defaultValue={broker?.username ?? ""}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Password"
            htmlFor={`${p}-pass`}
            hint={
              broker?.hasPassword
                ? "Stored encrypted and never shown. Leave blank to keep it."
                : "Stored encrypted, sent only to the edges of radios that use this broker."
            }
          >
            <Input
              id={`${p}-pass`}
              name="password"
              type="password"
              maxLength={256}
              autoComplete="new-password"
              placeholder={broker?.hasPassword ? "••••••••" : ""}
            />
          </Field>
        </div>
      ) : null}
      {auth === "token" ? (
        <Field
          label="Audience"
          htmlFor={`${p}-aud`}
          hint="The broker's host name, if it asks tokens to name it (the aud claim). Leave blank otherwise."
        >
          <Input
            id={`${p}-aud`}
            name="tokenAudience"
            maxLength={253}
            defaultValue={broker?.tokenAudience ?? ""}
            placeholder="mqtt.example.org"
            spellCheck={false}
            className="sm:max-w-sm"
          />
        </Field>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Saving…" : broker ? "Save" : "Add broker"}
        </Button>
        {state ? (
          <p className={state.ok ? "text-xs text-success-fg" : "text-xs text-destructive-fg"}>
            {state.message}
          </p>
        ) : null}
      </div>
    </form>
  );
}
