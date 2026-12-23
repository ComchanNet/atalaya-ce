"use client";
import { AlertDialog } from "radix-ui";
import { useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

interface Question {
  /** "Reboot Hilltop? It stops repeating for about a minute.": the question becomes the title. */
  text: string;
  /** What the button that goes ahead says. */
  action: ReactNode;
  destructive?: boolean;
}

/** Asks before something that is hard to undo. Render `dialog`, and await `confirm`. */
export function useConfirm(): { confirm: (q: Question) => Promise<boolean>; dialog: ReactNode } {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<(Question & { answer: (ok: boolean) => void }) | null>(null);
  // The dialog has no trigger of its own, so it cannot know where the keyboard was.
  const from = useRef<Element | null>(null);
  const confirm = (q: Question) =>
    new Promise<boolean>((answer) => {
      from.current = document.activeElement;
      setAsked({ ...q, answer });
      setOpen(true);
    });
  const [, title, more] = /^(.*?\?)\s+(.*)$/s.exec(asked?.text ?? "") ?? [null, asked?.text ?? "", ""];
  const dialog = (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) asked?.answer(false); // no effect once answered
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-[rgba(21,19,43,0.48)]" />
        <AlertDialog.Content
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            if (from.current instanceof HTMLElement) from.current.focus();
          }}
          {...(more ? {} : { "aria-describedby": undefined })}
          className="fixed left-1/2 top-1/2 z-50 grid max-h-[calc(100dvh-48px)] w-[calc(100%-48px)] max-w-[440px] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto rounded-[22px] bg-card p-6 text-left shadow-dialog"
        >
          <AlertDialog.Title className="font-display text-xl font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">
            {title}
          </AlertDialog.Title>
          {more ? (
            <AlertDialog.Description className="text-sm text-foreground-2 [overflow-wrap:anywhere]">
              {more}
            </AlertDialog.Description>
          ) : null}
          <div className="mt-2 flex flex-wrap justify-end gap-2">
            <AlertDialog.Cancel asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </AlertDialog.Cancel>
            <AlertDialog.Action asChild>
              <Button
                type="button"
                variant={asked?.destructive ? "destructive" : "default"}
                onClick={() => asked?.answer(true)}
              >
                {asked?.action}
              </Button>
            </AlertDialog.Action>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
  return { confirm, dialog };
}
