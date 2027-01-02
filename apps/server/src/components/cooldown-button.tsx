"use client";
import { useEffect, useState } from "react";
import type * as React from "react";
import { ActionButton } from "@/components/action-button";

/**
 * An ActionButton that stays off while a cooldown runs, counting it down. `cooldownMs` comes from
 * the server with each render, so a request made by someone else is counted too.
 */
export function CooldownButton({
  cooldownMs,
  disabled,
  children,
  ...props
}: React.ComponentProps<typeof ActionButton> & { cooldownMs: number }) {
  const [left, setLeft] = useState(cooldownMs);
  // A new cooldown from the server (after a request, or a reload) starts the count again.
  const [given, setGiven] = useState(cooldownMs);
  if (given !== cooldownMs) {
    setGiven(cooldownMs);
    setLeft(cooldownMs);
  }
  useEffect(() => {
    if (cooldownMs <= 0) return;
    const end = Date.now() + cooldownMs;
    const timer = setInterval(() => {
      const ms = Math.max(0, end - Date.now());
      setLeft(ms);
      if (ms === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownMs]);
  const seconds = Math.ceil(left / 1000);
  return (
    <ActionButton {...props} disabled={disabled || seconds > 0}>
      {children}
      {seconds > 0 ? (
        <span className="tabular-nums text-muted-foreground">
          {" "}
          · {seconds > 90 ? `${Math.ceil(seconds / 60)} min` : `${seconds} s`}
        </span>
      ) : null}
    </ActionButton>
  );
}
