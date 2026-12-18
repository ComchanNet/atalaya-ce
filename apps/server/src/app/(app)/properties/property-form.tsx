"use client";
import { useActionState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { createPropertyAction, updatePropertyAction } from "./actions";

type Values = { name: string; description: string | null; location: string | null };

/** Creates a property, or edits one when `propertyId` is given. */
export function PropertyForm({ propertyId, values }: { propertyId?: string; values?: Values }) {
  const [state, action, pending] = useActionState(
    propertyId ? updatePropertyAction : createPropertyAction,
    null,
  );
  const err = state?.fieldErrors ?? {};
  const key = propertyId ?? "new";
  return (
    <form action={action} className="grid gap-4">
      {propertyId ? <input type="hidden" name="propertyId" value={propertyId} /> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name" htmlFor={`name-${key}`} hint={err.name}>
          <Input
            id={`name-${key}`}
            name="name"
            required
            maxLength={80}
            defaultValue={values?.name}
            placeholder="Cedar Ridge"
            aria-invalid={!!err.name}
          />
        </Field>
        <Field label="Location (optional)" htmlFor={`location-${key}`} hint={err.location}>
          <Input
            id={`location-${key}`}
            name="location"
            maxLength={120}
            defaultValue={values?.location ?? ""}
            placeholder="Town, region or site"
          />
        </Field>
      </div>
      <Field label="Description (optional)" htmlFor={`description-${key}`} hint={err.description}>
        <Input
          id={`description-${key}`}
          name="description"
          maxLength={500}
          defaultValue={values?.description ?? ""}
          placeholder="What these repeaters cover, who looks after them"
        />
      </Field>
      {state?.message ? <Alert variant={state.ok ? "success" : "destructive"}>{state.message}</Alert> : null}
      <div>
        <Button type="submit" disabled={pending}>
          {pending ? "Saving…" : propertyId ? "Save" : "Create property"}
        </Button>
      </div>
    </form>
  );
}
