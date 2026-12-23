"use client";
import { MoreHorizontal } from "lucide-react";
import { useActionState, useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { useConfirm } from "@/components/confirm";
import { attempt } from "@/lib/attempt";
import type { ActionState } from "@/server/errors";
import { sendSetupLinkAction, setDisabledAction, setRoleAction, setTemporaryPasswordAction } from "./actions";

type Row = { id: string; username: string; role: string; banned: boolean };

export function UserActions({ user, isSelf }: { user: Row; isSelf: boolean }) {
  const [result, setResult] = useState<ActionState>(null);
  const [pending, start] = useTransition();
  const [showPassword, setShowPassword] = useState(false);
  const [pwState, pwAction, pwPending] = useActionState(async (prev: ActionState, fd: FormData) => {
    const r = await setTemporaryPasswordAction(prev, fd);
    if (r?.ok) setShowPassword(false);
    setResult(r);
    return r;
  }, null);

  const { confirm, dialog } = useConfirm();
  const run = async (
    fn: (fd: FormData) => Promise<ActionState>,
    extra: Record<string, string>,
    confirmText?: string,
  ) => {
    if (confirmText) {
      // Let the menu close first: it takes the focus back as it does.
      await new Promise((r) => setTimeout(r));
      if (!(await confirm({ text: confirmText, action: "Disable account", destructive: true }))) return;
    }
    const fd = new FormData();
    fd.set("userId", user.id);
    for (const [k, v] of Object.entries(extra)) fd.set(k, v);
    start(async () => setResult(await attempt(() => fn(fd))));
  };

  const shown = showPassword ? (pwState?.ok ? null : pwState) : result;
  return (
    <div className="grid justify-items-end gap-2">
      {dialog}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            disabled={pending}
            aria-label={`Actions for ${user.username}`}
          >
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => run(sendSetupLinkAction, {})}>
            Email a password link
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setShowPassword(true)}>
            Set a temporary password…
          </DropdownMenuItem>
          {!isSelf ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() =>
                  run(setRoleAction, { role: user.role === "site_admin" ? "user" : "site_admin" })
                }
              >
                {user.role === "site_admin" ? "Remove site admin" : "Make site admin"}
              </DropdownMenuItem>
              <DropdownMenuItem
                destructive={!user.banned}
                onSelect={() =>
                  run(
                    setDisabledAction,
                    { disable: String(!user.banned) },
                    user.banned
                      ? undefined
                      : `Disable ${user.username}? They are signed out and cannot sign in until enabled.`,
                  )
                }
              >
                {user.banned ? "Enable account" : "Disable account"}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {showPassword ? (
        <form action={pwAction} className="flex items-center gap-2">
          <input type="hidden" name="userId" value={user.id} />
          <Input
            name="password"
            placeholder="At least 12 characters"
            aria-label={`Temporary password for ${user.username}`}
            className="h-8 w-52"
            minLength={12}
            required
            autoComplete="off"
            autoFocus
          />
          <Button type="submit" size="sm" disabled={pwPending}>
            Set
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setShowPassword(false)}>
            Cancel
          </Button>
        </form>
      ) : null}
      {shown?.message || shown?.fieldErrors ? (
        <Alert variant={shown.ok ? "success" : "destructive"} className="max-w-xs text-left text-xs">
          {shown.message ?? Object.values(shown.fieldErrors ?? {})[0]}
        </Alert>
      ) : null}
    </div>
  );
}
