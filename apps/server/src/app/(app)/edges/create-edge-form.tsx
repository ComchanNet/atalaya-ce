"use client";
import Link from "next/link";
import { useActionState } from "react";
import { KeyReveal } from "@/components/key-reveal";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field } from "@/components/ui/label";
import { createEdgeAction } from "./actions";

export function CreateEdgeForm({ publicUrl, image }: { publicUrl: string; image: string }) {
  const [state, action, pending] = useActionState(createEdgeAction, null);

  if (state?.ok && state.key) {
    return (
      <div className="grid gap-3">
        <Alert variant="success">{state.message}</Alert>
        <KeyReveal apiKey={state.key} publicUrl={publicUrl} image={image} />
        <div className="flex gap-2">
          <Button asChild>
            <Link href={`/edges/${state.edgeId}`}>Open the edge</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form action={action} className="flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 basis-52">
        <Field
          label="Name"
          htmlFor="edge-name"
          hint={state?.fieldErrors?.name ?? "Where it runs, e.g. “Hilltop Pi”."}
        >
          <Input
            id="edge-name"
            name="name"
            required
            maxLength={80}
            aria-invalid={!!state?.fieldErrors?.name}
          />
        </Field>
      </div>
      <Button type="submit" disabled={pending} className="mb-[22px]">
        {pending ? "Creating…" : "Create edge →"}
      </Button>
    </form>
  );
}
