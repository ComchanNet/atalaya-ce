"use client";
import { Bell, BellOff } from "lucide-react";
import { useOptimistic, useTransition } from "react";
import { setMuteAction } from "@/app/(app)/settings/notifications/actions";
import { Button } from "@/components/ui/button";

/** Mutes this repeater or edge for the signed-in user: no notifications about it on any channel. */
export function MuteButton({ type, id, muted }: { type: "repeater" | "edge"; id: string; muted: boolean }) {
  const [shown, setShown] = useOptimistic(muted);
  const [pending, start] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      aria-pressed={shown}
      disabled={pending}
      onClick={() =>
        start(async () => {
          setShown(!shown);
          await setMuteAction(type, id, !shown);
        })
      }
    >
      {shown ? <BellOff /> : <Bell />}
      {shown ? "Notifications muted" : "Mute notifications"}
    </Button>
  );
}
