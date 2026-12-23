"use client";
import { useRouter } from "next/navigation";
import { startTransition, useActionState } from "react";
import { ActionButton } from "@/components/action-button";
import { useConfirm } from "@/components/confirm";
import { KeyReveal } from "@/components/key-reveal";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { attempt } from "@/lib/attempt";
import { deleteEdgeAction, revokeEdgeAction, rotateEdgeKeyAction } from "../actions";

type RotateState = Awaited<ReturnType<typeof rotateEdgeKeyAction>>;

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
  const [state, rotate, rotating] = useActionState(
    async (prev: RotateState, fd: FormData): Promise<RotateState> =>
      attempt(() => rotateEdgeKeyAction(prev, fd)),
    null,
  );
  const { confirm, dialog } = useConfirm();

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
        <Button
          type="button"
          variant="outline"
          disabled={rotating}
          onClick={async () => {
            const text = `Create a new key for ${name}? The current key stops working at once.`;
            if (!(await confirm({ text, action: "Rotate key", destructive: true }))) return;
            const fd = new FormData();
            fd.set("edgeId", edgeId);
            startTransition(() => rotate(fd));
          }}
        >
          Rotate key
        </Button>
        {dialog}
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
