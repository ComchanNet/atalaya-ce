"use client";
import { X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useRef, useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { Field, Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { attempt } from "@/lib/attempt";
import { boardLabel, suggestBoards, type FirmwareSource, type FirmwareStage } from "@/lib/firmware-files";
import { cn } from "@/lib/utils";
import type { PreparedFirmware } from "@/server/services/firmware";
import {
  firmwareReleasesAction,
  installFirmwareAction,
  prepareReleaseAction,
  type ReleaseChoice,
} from "../firmware-actions";

const SOURCES = [
  ["official", "MeshCore"],
  ["observer", "MeshCore Observer"],
  ["upload", "Upload a file"],
] as const satisfies readonly (readonly [FirmwareSource, string])[];

const ABOUT: Record<FirmwareSource, string> = {
  official: "The official companion firmware, for USB. The radio stays on this cable.",
  observer:
    "The observer project's companion firmware, for ESP32 boards. It publishes what it hears by itself, and talks to the edge over Wi-Fi instead of USB.",
  upload:
    "A .bin file for an ESP32 board, or the .zip package for an nRF52 board. It has to be companion firmware.",
};
const STAGE: Record<FirmwareStage, string> = { release: "", beta: " (beta)", alpha: " (alpha)" };

interface Radio {
  id: string;
  name: string;
  model: string | null;
  /** The board its last installed file was for. */
  board: string | null;
}

/** Chooses a firmware file, shows what it is, and has it installed once its owner is sure. */
export function FirmwareDialog({ radio, disabled }: { radio: Radio; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<FirmwareSource>("official");
  const [lists, setLists] = useState<Partial<Record<FirmwareSource, ReleaseChoice[]>>>({});
  const [release, setRelease] = useState(0);
  const [board, setBoard] = useState(radio.board ?? "");
  const [upload, setUpload] = useState<File | null>(null);
  const [file, setFile] = useState<PreparedFirmware | null>(null);
  const [sure, setSure] = useState(false);
  const [onWifi, setOnWifi] = useState(false);
  const [wifi, setWifi] = useState({ ssid: "", password: "" });
  const [error, setError] = useState<string>();
  const [pending, start] = useTransition();
  // The answer to a choice that was changed since, or a dialog that was closed, is of no use.
  const turn = useRef(0);

  const load = async (from: FirmwareSource) => {
    if (from === "upload" || lists[from]) return;
    const mine = turn.current;
    const r = await attempt(() => firmwareReleasesAction(from));
    if (r.ok) setLists((l) => ({ ...l, [from]: r.releases }));
    else if (mine === turn.current) setError(r.message);
  };
  const choose = (from: FirmwareSource) => {
    turn.current++;
    setSource(from);
    setRelease(0);
    setError(undefined);
    void load(from);
  };
  const back = () => {
    turn.current++;
    setFile(null);
    setUpload(null); // the file field comes back empty
    setSure(false);
    setOnWifi(false);
    setError(undefined);
  };

  const releases = lists[source];
  const chosen = releases?.[release];
  const boards = chosen?.files.map((f) => f.board) ?? [];
  const suggested = suggestBoards(radio.model ?? undefined, boards);
  const picked = chosen?.files.find((f) => f.board === board);
  const needsWifi = file?.role === "observer" || onWifi;

  const next = () =>
    start(async () => {
      setError(undefined);
      const mine = ++turn.current;
      const r =
        source === "upload"
          ? await attempt(() => sendFile(radio.id, upload!))
          : await attempt(() => prepareReleaseAction({ radioId: radio.id, source, sha256: picked!.sha256 }));
      if (mine !== turn.current) return;
      if (r.ok) setFile(r.file);
      else setError(r.message);
    });
  const install = () =>
    start(async () => {
      setError(undefined);
      const r = await attempt(() =>
        installFirmwareAction({
          radioId: radio.id,
          sha256: file!.sha256,
          boardConfirmed: sure,
          ...(needsWifi ? { wifi } : {}),
        }),
      );
      if (!r.ok) return setError(r.message);
      close();
    });
  const close = () => {
    setOpen(false);
    back();
    setWifi({ ssid: "", password: "" });
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        if (!o) return close();
        setOpen(true);
        void load(source);
      }}
    >
      <Dialog.Trigger asChild>
        <Button type="button" size="sm" variant="outline" disabled={disabled}>
          Install firmware
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgba(21,19,43,0.48)]" />
        <Dialog.Content
          aria-describedby="firmware-step"
          className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-48px)] w-[calc(100%-48px)] max-w-[560px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[22px] bg-card shadow-dialog"
        >
          <form
            method="post"
            onSubmit={(e) => {
              e.preventDefault();
              if (file) install();
              else next();
            }}
            className="flex flex-col gap-5 p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Dialog.Title className="font-display text-2xl font-semibold tracking-[-0.01em]">
                  Install firmware
                </Dialog.Title>
                <p id="firmware-step" className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                  {file ? "Step 2 of 2 · Check and install" : "Step 1 of 2 · Choose the firmware"} ·{" "}
                  {radio.name}
                </p>
              </div>
              <Dialog.Close
                aria-label="Close"
                className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-border bg-card text-foreground-2"
              >
                <X className="size-4" aria-hidden />
              </Dialog.Close>
            </div>

            {file ? (
              <Check
                file={file}
                radio={radio}
                sure={sure}
                setSure={setSure}
                onWifi={onWifi}
                setOnWifi={setOnWifi}
                needsWifi={needsWifi}
                wifi={wifi}
                setWifi={setWifi}
              />
            ) : (
              <>
                <div className="grid gap-2">
                  <div
                    role="group"
                    aria-label="Where the firmware comes from"
                    className="grid grid-cols-3 gap-1 rounded-xl border border-border p-1"
                  >
                    {SOURCES.map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={source === value}
                        onClick={() => choose(value)}
                        className={cn(
                          "min-h-9 rounded-[9px] px-1 text-[13px] font-medium",
                          source === value
                            ? "bg-primary text-primary-foreground"
                            : "text-foreground-2 hover:bg-muted",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <p className="text-[13px] text-muted-foreground">{ABOUT[source]}</p>
                </div>
                {source === "upload" ? (
                  <Field label="Firmware file" htmlFor="firmware-file">
                    <Input
                      id="firmware-file"
                      type="file"
                      accept=".bin,.zip"
                      onChange={(e) => setUpload(e.target.files?.[0] ?? null)}
                      className="py-2 file:mr-3 file:border-0 file:bg-transparent file:text-sm file:font-medium"
                    />
                  </Field>
                ) : !releases ? (
                  error ? null : (
                    <p role="status" className="py-4 text-center text-sm text-muted-foreground">
                      Loading the releases…
                    </p>
                  )
                ) : !chosen ? (
                  <Alert>There is no release that can be installed over USB right now.</Alert>
                ) : (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Version" htmlFor="firmware-version">
                      <Select
                        id="firmware-version"
                        value={release}
                        onChange={(e) => setRelease(Number(e.target.value))}
                      >
                        {releases.map((r, i) => (
                          <option key={`${r.page} ${r.version}`} value={i}>
                            {r.version}
                            {STAGE[r.stage]}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field
                      label="Board"
                      htmlFor="firmware-board"
                      {...(radio.model ? { hint: `The radio says it is a ${radio.model}.` } : {})}
                    >
                      <Select
                        id="firmware-board"
                        value={picked ? board : ""}
                        onChange={(e) => setBoard(e.target.value)}
                      >
                        <option value="" disabled>
                          Choose your board
                        </option>
                        {suggested.length ? (
                          <optgroup label="Most likely">
                            {suggested.map((b) => (
                              <option key={b} value={b}>
                                {boardLabel(b)}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        <optgroup label={suggested.length ? "Other boards" : "Boards"}>
                          {boards
                            .filter((b) => !suggested.includes(b))
                            .map((b) => (
                              <option key={b} value={b}>
                                {boardLabel(b)}
                              </option>
                            ))}
                        </optgroup>
                      </Select>
                    </Field>
                    <a
                      href={chosen.page}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[13px] text-primary-strong hover:text-link-hover sm:col-span-2"
                    >
                      What is new in this release ↗
                    </a>
                  </div>
                )}
              </>
            )}

            {error ? <Alert variant="destructive">{error}</Alert> : null}

            <div className="flex flex-wrap justify-end gap-2">
              {/* With keys: a click on Back that turns it into the submit button also submits. */}
              {file ? (
                <>
                  <Button key="back" type="button" variant="outline" onClick={back} disabled={pending}>
                    Back
                  </Button>
                  <Button
                    key="install"
                    type="submit"
                    disabled={pending || !sure || (needsWifi && !wifi.ssid)}
                  >
                    {pending ? "Starting…" : "Install"}
                  </Button>
                </>
              ) : (
                <Button
                  key="next"
                  type="submit"
                  disabled={pending || !(source === "upload" ? upload : picked)}
                >
                  {pending ? (source === "upload" ? "Uploading…" : "Downloading…") : "Continue"}
                </Button>
              )}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

async function sendFile(
  radioId: string,
  file: File,
): Promise<{ ok: true; file: PreparedFirmware } | { ok: false; message: string }> {
  const res = await fetch(`/api/radios/${radioId}/firmware?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: file,
  });
  return (await res.json()) as { ok: true; file: PreparedFirmware } | { ok: false; message: string };
}

/** What the file is, what it means for the radio, and what is still needed. */
function Check({
  file,
  radio,
  sure,
  setSure,
  onWifi,
  setOnWifi,
  needsWifi,
  wifi,
  setWifi,
}: {
  file: PreparedFirmware;
  radio: Radio;
  sure: boolean;
  setSure: (on: boolean) => void;
  onWifi: boolean;
  setOnWifi: (on: boolean) => void;
  needsWifi: boolean;
  wifi: { ssid: string; password: string };
  setWifi: (w: { ssid: string; password: string }) => void;
}) {
  const rows = [
    ["File", file.name],
    ...(file.version ? [["Version", file.version]] : []),
    ...(file.board ? [["Board", boardLabel(file.board)]] : []),
    ["Chip", file.chip],
    ["Size", `${Math.max(1, Math.round(file.size / 1024))} KB`],
  ];
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-xl border border-border bg-surface px-4 py-3 text-[13px]">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      {file.stage === "alpha" || file.stage === "beta" ? (
        <Alert variant="warning">
          This is {file.stage === "alpha" ? "an alpha" : "a beta"}: a version its makers still test.
        </Alert>
      ) : null}
      {file.role === "unknown" ? (
        <>
          <Alert variant="warning">
            Its name does not say what kind of firmware this is. Atalaya can only reach companion firmware for
            USB, or observer companion firmware. With any other kind the radio is lost to Atalaya until you
            install another.
          </Alert>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="firmware-on-wifi">This is observer firmware, which talks over Wi-Fi</Label>
            <Switch id="firmware-on-wifi" on={onWifi} onChange={setOnWifi} />
          </div>
        </>
      ) : null}
      {needsWifi ? (
        <Alert variant="warning">
          With observer firmware the radio answers its edge over Wi-Fi only. It can update itself from then
          on, but Atalaya cannot install another kind of firmware on it again: that takes MeshCore&apos;s own
          flasher, and a cable.
        </Alert>
      ) : null}
      {needsWifi ? (
        <fieldset className="grid gap-4 sm:grid-cols-2">
          <legend className="mb-3 text-[13px] text-muted-foreground">
            The radio joins this network, and its edge must be able to reach it there. The password goes to
            the radio and is not kept in Atalaya.
          </legend>
          <Field label="Wi-Fi name" htmlFor="firmware-ssid">
            <Input
              id="firmware-ssid"
              value={wifi.ssid}
              maxLength={32}
              autoComplete="off"
              onChange={(e) => setWifi({ ...wifi, ssid: e.target.value })}
            />
          </Field>
          <Field label="Wi-Fi password" htmlFor="firmware-wifi-password" hint="Empty for an open network.">
            <Input
              id="firmware-wifi-password"
              type="password"
              value={wifi.password}
              maxLength={63}
              autoComplete="off"
              onChange={(e) => setWifi({ ...wifi, password: e.target.value })}
            />
          </Field>
        </fieldset>
      ) : null}
      <p className="text-[13px] text-foreground-2">
        Installing takes a minute or two. The radio is offline meanwhile, so repeaters cannot be reached
        through it. It keeps its name, keys and settings. If it goes wrong, the radio may not start until
        firmware is installed on it again, which works from here too.
      </p>
      <label className="flex cursor-pointer items-start gap-2.5 text-[13px] font-medium">
        <input
          type="checkbox"
          checked={sure}
          onChange={(e) => setSure(e.target.checked)}
          className="mt-0.5 size-4 shrink-0 accent-primary"
        />
        <span>
          This file is for my board
          {radio.model ? `, a ${radio.model}` : ""}. Atalaya checks the chip, but not the board.
        </span>
      </label>
    </>
  );
}
