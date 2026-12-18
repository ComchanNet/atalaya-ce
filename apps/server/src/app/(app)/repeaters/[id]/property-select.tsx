"use client";
import { useState, useTransition } from "react";
import { setRepeaterPropertyAction } from "@/app/(app)/properties/actions";
import { Select } from "@/components/ui/input";

/** Moves a repeater into one of the owner's properties, or out of any. Saves on change. */
export function PropertySelect({
  repeaterId,
  current,
  properties,
}: {
  repeaterId: string;
  current: string | null;
  properties: { id: string; name: string }[];
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  return (
    <span className="inline-flex flex-col gap-1">
      <Select
        id="repeater-property"
        defaultValue={current ?? ""}
        disabled={pending}
        className="w-64"
        onChange={(e) => {
          const fd = new FormData();
          fd.set("repeaterId", repeaterId);
          fd.set("propertyId", e.target.value);
          start(async () => {
            const r = await setRepeaterPropertyAction(fd);
            setError(r && !r.ok ? r.message : undefined);
          });
        }}
      >
        <option value="">No property</option>
        {properties.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </Select>
      {error ? <span className="text-xs text-destructive-fg">{error}</span> : null}
    </span>
  );
}
