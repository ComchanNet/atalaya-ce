"use client";
import Link from "next/link";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { Wizard, WizardEvent } from "@/lib/device-setup";
import { cn } from "@/lib/utils";
import { ProblemAlert } from "./problem-alert";
import type { Device } from "./use-device";

export interface StepProps {
  w: Wizard;
  dispatch: (e: WizardEvent) => void;
}

/** A choice with a line that explains it. */
function Choice({
  name,
  label,
  text,
  checked,
  disabled,
  onChoose,
}: {
  name: string;
  label: string;
  text: string;
  checked: boolean;
  disabled?: boolean;
  onChoose: () => void;
}) {
  return (
    <label
      className={cn(
        "flex items-start gap-3 rounded-[14px] border p-3.5 text-sm",
        checked ? "border-primary bg-primary-soft" : "border-input",
        disabled && "text-muted-foreground",
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChoose}
        className="mt-0.5 size-4 shrink-0 accent-primary"
      />
      <span className="min-w-0">
        <span className="block font-medium">{label}</span>
        <span className={cn("block text-[13px]", checked ? "text-foreground-2" : "text-muted-foreground")}>
          {text}
        </span>
      </span>
    </label>
  );
}

export function DeviceStep({ w, dispatch, device }: StepProps & { device: Device }) {
  const board = w.firmware!.board;
  const looking = device.busy === "looking";
  const now = w.found?.now;
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle tabIndex={-1} className="outline-none">
            Which board is it?
          </CardTitle>
          <CardDescription>
            Several boards look the same over USB, so check the name printed on yours.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div role="radiogroup" aria-label="Board" className="grid gap-3 sm:grid-cols-2">
            {w.offered.map(({ board: b }) => (
              <Choice
                key={b.id}
                name="board"
                label={b.label}
                text={b.note}
                checked={b.id === board.id}
                disabled={looking}
                onChoose={() => dispatch({ type: "board", id: b.id })}
              />
            ))}
          </div>
          <p className="text-[13px] text-muted-foreground">
            Another board? More appear here when their firmware is released. Until then, run the edge{" "}
            <Link href="/edges" className="text-foreground underline underline-offset-2">
              on a computer
            </Link>
            .
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Plug it in and connect</CardTitle>
          <CardDescription>
            Use a USB cable that carries data. Close other programs that use the radio, such as the MeshCore
            flasher.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {w.problem ? <ProblemAlert problem={w.problem} /> : null}
          {w.found ? (
            <>
              <Alert variant="success">
                <strong>{board.label} found.</strong> {w.found.chip}, {board.flashMB} MB.{" "}
                {now
                  ? `It runs MeshCore ${now.version}${now.name ? ` as “${now.name}”` : ""}${now.board ? `, and says it is a ${now.board}` : ""}.`
                  : "MeshCore does not answer on it."}
              </Alert>
              <fieldset className="grid min-w-0 gap-2.5">
                <legend className="mb-2 text-sm font-medium">What should happen to what is on it?</legend>
                <Choice
                  name="mode"
                  label="Keep its settings"
                  text={
                    w.mustErase ??
                    (now
                      ? "Replaces only the program. Its name, key, contacts and channels stay."
                      : "Choose this if it ran MeshCore before, also when an installation stopped half way. This page cannot tell.")
                  }
                  checked={w.keep}
                  disabled={!!w.mustErase}
                  onChoose={() => dispatch({ type: "keep", keep: true })}
                />
                <Choice
                  name="mode"
                  label="Erase everything and start new"
                  text="It gets a new key. Repeaters that trust the old key must be enrolled again."
                  checked={!w.keep}
                  onChoose={() => dispatch({ type: "keep", keep: false })}
                />
              </fieldset>
              <div>
                <Button type="button" onClick={() => dispatch({ type: "next" })}>
                  Continue
                </Button>
              </div>
            </>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" disabled={looking} onClick={device.connect}>
                {looking ? "Looking at it…" : w.problem ? "Connect again" : "Connect over USB"}
              </Button>
              <p role="status" className="text-[13px] text-muted-foreground">
                {looking ? "This takes up to half a minute. Nothing is changed yet." : ""}
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </>
  );
}
