"use client";
import { useRouter } from "next/navigation";
import { useActionState } from "react";
import { ActionButton } from "@/components/action-button";
import { KeyReveal } from "@/components/key-reveal";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { deleteEdgeAction, revokeEdgeAction, rotateEdgeKeyAction } from "../actions";

export function KeyActions({
  edgeId,
  name,
  revoked,
  publicUrl,
  image,
}: {
  edgeId: string;
  name: string;
  revoked: boolean;
  publicUrl: string;
  image: string;
}) {
  const router = useRouter();
  const [state, rotate, rotating] = useActionState(rotateEdgeKeyAction, null);

  if (revoked) {
    return (
      <ActionButton
        action={async (fd) => {
          const r = await deleteEdgeAction(fd);
          if (r?.ok) router.replace("/edges");
          return r;
        }}
        fields={{ edgeId }}
        variant="destructive"
        size="default"
        confirm={`Delete ${name}? This cannot be undone.`}
      >
        Delete edge
      </ActionButton>
    );
  }
  return (
    <div className="grid max-w-3xl gap-3">
      <div className="flex flex-wrap gap-2">
        <form
          method="post"
          action={rotate}
          onSubmit={(e) => {
            if (!window.confirm(`Create a new key for ${name}? The current key stops working at once.`))
              e.preventDefault();
          }}
        >
          <input type="hidden" name="edgeId" value={edgeId} />
          <Button type="submit" variant="outline" disabled={rotating}>
            Rotate key
          </Button>
        </form>
        <ActionButton
          action={revokeEdgeAction}
          fields={{ edgeId }}
          variant="destructive-outline"
          size="default"
          confirm={`Revoke ${name}'s key? The edge is disconnected and cannot reconnect with it.`}
        >
          Revoke
        </ActionButton>
      </div>
      {state?.message && !state.ok ? <Alert variant="destructive">{state.message}</Alert> : null}
      {state?.ok && state.key ? <KeyReveal apiKey={state.key} publicUrl={publicUrl} image={image} /> : null}
    </div>
  );
}
