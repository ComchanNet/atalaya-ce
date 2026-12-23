"use client";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Problem } from "@/components/problem";
import { Button } from "@/components/ui/button";

/** A page that failed, with a way to load it again. */
export function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Problem title="This page could not be shown">
      <p role="alert" className="text-sm text-foreground-2">
        Atalaya could not be reached, or something failed on the server. Nothing was changed by it.
      </p>
      <Button
        type="button"
        disabled={pending}
        onClick={() =>
          start(() => {
            router.refresh();
            reset();
          })
        }
      >
        {pending ? "Loading…" : "Try again"}
      </Button>
      {error.digest ? (
        <p className="text-xs text-muted-foreground">
          If it keeps failing, give a server admin this code from the log:{" "}
          <span className="font-mono text-foreground">{error.digest}</span>
        </p>
      ) : null}
    </Problem>
  );
}
