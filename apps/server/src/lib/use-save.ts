"use client";
import { useState, useTransition } from "react";
import { attempt } from "./attempt";

/**
 * Saves one choice at a time. `show` sets the optimistic value, which goes back by itself if saving
 * fails; `error` then says so.
 */
export function useSave() {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  const save = (
    show: (() => void) | null,
    action: () => Promise<{ ok: boolean; message?: string } | null | void>,
  ) =>
    start(async () => {
      show?.();
      const r = await attempt(action);
      setError(
        r && !r.ok ? (r.message ?? "That could not be saved. Reload the page and try again.") : undefined,
      );
    });
  return { pending, error, save };
}
