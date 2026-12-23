"use client";
import { Bell, BellOff } from "lucide-react";
import { useOptimistic } from "react";
import { setMuteAction } from "@/app/(app)/settings/notifications/actions";
import { Button } from "@/components/ui/button";
import { useSave } from "@/lib/use-save";

/** Mutes this repeater or edge for the signed-in user: no notifications about it on any channel. */
export function MuteButton({ type, id, muted }: { type: "repeater" | "edge"; id: string; muted: boolean }) {
  const [shown, setShown] = useOptimistic(muted);
  const { pending, error, save } = useSave();
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        variant="outline"
        size="sm"
        aria-pressed={shown}
        disabled={pending}
        onClick={() =>
          save(
            () => setShown(!shown),
            () => setMuteAction(type, id, !shown),
          )
        }
      >
        {shown ? <BellOff /> : <Bell />}
        {shown ? "Notifications muted" : "Mute notifications"}
      </Button>
      {error ? (
        <span role="alert" className="max-w-xs text-xs text-destructive-fg">
          {error}
        </span>
      ) : null}
    </span>
  );
}
