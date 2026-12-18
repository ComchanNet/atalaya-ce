"use client";
import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import type { ActionState } from "@/server/errors";
import { setPathHashSizeAction } from "../actions";

const SIZES = [1, 2, 3] as const;

/**
 * The radio's path hash size: kept by the server, set on the radio by the edge whenever it
 * connects. `current` is what the radio reports, `wanted` what was chosen here.
 */
export function PathHashForm({
  radioId,
  current,
  wanted,
  error,
}: {
  radioId: string;
  current?: number;
  wanted?: number;
  error?: string;
}) {
  const [state, action, pending] = useActionState(
    async (_prev: ActionState, formData: FormData) => setPathHashSizeAction(formData),
    null,
  );
  const shown = wanted ?? current ?? 1;
  const differs = wanted !== undefined && current !== undefined && wanted !== current;
  return (
    <form action={action} className="grid gap-1.5">
      <input type="hidden" name="radioId" value={radioId} />
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`hash-${radioId}`} className="text-[13px] font-medium">
          Path hash size
        </label>
        <select
          id={`hash-${radioId}`}
          name="pathHashSize"
          defaultValue={String(shown)}
          key={shown}
          className="h-8 rounded-lg border border-border bg-surface px-2 text-[13px]"
        >
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}-byte
            </option>
          ))}
        </select>
        <Button type="submit" size="sm" variant="outline" disabled={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        {current !== undefined ? (
          <span className="text-xs text-muted-foreground">The radio uses {current}-byte hashes.</span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        The size of each hop&apos;s hash in floods this radio starts, and so in the paths it learns from their
        replies. Repeaters on v1.13 and older drop 2- and 3-byte paths.
      </p>
      {differs || error ? (
        <p className="text-xs text-warning-fg">
          {error ?? `Not set yet: the radio uses ${current}-byte hashes until the edge reconnects to it.`}
        </p>
      ) : null}
      {state ? (
        <p className={state.ok ? "text-xs text-success-fg" : "text-xs text-destructive-fg"}>
          {state.message}
        </p>
      ) : null}
    </form>
  );
}
