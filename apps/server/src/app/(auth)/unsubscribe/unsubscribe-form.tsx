"use client";
import Link from "next/link";
import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { unsubscribeAction } from "./actions";

export function UnsubscribeForm({ token, label }: { token: string; label: string }) {
  const [result, setResult] = useState<boolean | null>(null);
  const [pending, start] = useTransition();

  if (result === true)
    return (
      <div className="grid gap-4">
        <Alert variant="success">
          Done. You will no longer get emails for “{label}”. You can turn them back on in your notification
          settings.
        </Alert>
        <Link
          href="/settings/notifications"
          className="text-center text-[13px] font-medium text-primary-strong hover:text-link-hover"
        >
          Notification settings
        </Link>
      </div>
    );

  return (
    <div className="grid gap-4">
      {result === false ? <Alert variant="destructive">That did not work. Please try again.</Alert> : null}
      <Button
        disabled={pending}
        onClick={() =>
          start(async () => {
            setResult((await unsubscribeAction(token)).ok);
          })
        }
      >
        {pending ? "Stopping…" : "Stop these emails"}
      </Button>
    </div>
  );
}
