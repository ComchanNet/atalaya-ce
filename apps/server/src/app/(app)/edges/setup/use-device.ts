"use client";
// Does what the wizard says with the device on this computer's USB: looks at it, writes its firmware,
// sets it up and waits for it at the server. The only part of the page that touches a port. The key it
// gets for the device stays in here, and is used again when a later step has to be repeated.
import { delay } from "@atalaya/driver-core";
import {
  eraseAndWrite,
  FlashError,
  readChip,
  readDevice,
  setUpDevice,
  writeEsp32,
  type SetupStep,
} from "@atalaya/flash";
import { browserMd5, NoPortChosen, WebSerialPorts, type SerialLike } from "@atalaya/flash/web-serial";
import { useEffect, useRef, useState } from "react";
import {
  deviceSettings,
  edgeTarget,
  problemFrom,
  reduce,
  type Phase,
  type Problem,
  type Wizard,
  type WizardEvent,
} from "@/lib/device-setup";
import { attachDeviceRadioAction } from "../actions";
import { deviceKeyAction, deviceObserverAction, setupStateAction } from "./actions";

const PHASE: Record<SetupStep, Phase> = {
  console: "restarting",
  settings: "settings",
  restart: "wifi",
  wifi: "wifi",
  atalaya: "atalaya",
};
/** How long the device's radio may take to show up at the server once it says that it is online. */
const RADIO_MS = 30_000;
const UNREACHED = "Atalaya could not be reached. Check this computer’s connection.";

export const serialOf = () => (navigator as Navigator & { serial?: SerialLike }).serial;

/** A call to the server, whose own failures come as an error with nothing to read in it. */
async function reached<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch {
    throw new Error(UNREACHED);
  }
}

async function firmwareFile(sha256: string): Promise<Uint8Array> {
  const res = await reached(fetch(`/api/firmware/edge/${sha256}`));
  if (!res.ok) {
    if (res.status === 401) throw new Error("You are signed out. Sign in again in another tab.");
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      res.status === 404 || !error ? "This firmware is not there any more. Reload the page." : error,
    );
  }
  const bytes = new Uint8Array(await reached(res.arrayBuffer()));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  if ([...hash].map((b) => b.toString(16).padStart(2, "0")).join("") !== sha256)
    throw new Error("The firmware did not arrive whole. Nothing was changed.");
  return bytes;
}

export function useDevice(w: Wizard, dispatch: (e: WizardEvent) => void, serverUrl: string) {
  /** What it is busy with. */
  const [busy, setBusy] = useState<"looking" | "installing" | "moving" | null>(null);
  /** Set while the browser's list has to be opened again, which takes a click. */
  const [chooseAgain, setChooseAgain] = useState<(() => void) | null>(null);
  const ports = useRef<WebSerialPorts | null>(null);
  const edge = useRef<{ edgeId: string; key: string | null } | null>(null);
  /** What a new edge for this device is known by, also when the server's answer does not arrive. */
  const newEdgeId = useRef<string | null>(null);
  const files = useRef(new Map<string, Uint8Array>());

  // A tab that is closed now leaves a device that does not start.
  useEffect(() => {
    if (busy !== "installing") return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [busy]);

  // A page that is left must not go on in the background, nor keep the port from the next one.
  useEffect(() => () => void ports.current?.release(), []);

  async function connect() {
    const [serial, firmware] = [serialOf(), w.firmware];
    if (!serial || !firmware || busy) return;
    dispatch({ type: "clear" });
    setBusy("looking");
    try {
      const at = new WebSerialPorts(
        serial,
        firmware.board.usb,
        () =>
          new Promise<void>((resolve) =>
            setChooseAgain(() => () => {
              setChooseAgain(null);
              resolve();
            }),
          ),
      );
      ports.current = at;
      await at.choose();
      // Before its chip: looking at that restarts it.
      const now = await readDevice(at, at.path);
      const chip = await readChip(at, at.path, firmware.app.size);
      dispatch({ type: "found", found: { ...chip, now } });
    } catch (error) {
      if (!(error instanceof NoPortChosen))
        dispatch({ type: "problem", problem: problemFrom(error, w, serverUrl) });
    } finally {
      setBusy(null);
    }
  }

  /** The key for the device. Asked for once: another try sets the same edge up again. */
  async function deviceEdge(now: Wizard) {
    if (!edge.current?.key) {
      newEdgeId.current ??= crypto.randomUUID();
      const made = await reached(
        deviceKeyAction({
          to: edge.current ? { edgeId: edge.current.edgeId } : edgeTarget(now, newEdgeId.current),
          install: {
            board: now.firmware!.board.id,
            version: now.firmware!.version,
            erased: !now.keep,
          },
        }),
      );
      if (!made.ok) throw new Error(made.message);
      edge.current = { edgeId: made.edgeId, key: made.key };
    }
    return { url: serverUrl, key: edge.current.key! };
  }

  /** What is left once the device is online. Null: nothing. */
  async function atServer(
    now: Wizard,
    edgeId: string,
    send: (e: WizardEvent) => void,
  ): Promise<Problem | null> {
    const { observer, region, brokerIds, services } = now.form;
    const until = Date.now() + RADIO_MS;
    for (;;) {
      const got = await reached(setupStateAction(edgeId));
      if (!got.ok) throw new Error(got.message);
      const { radio } = got.state;
      if (radio?.state === "elsewhere") return { kind: "elsewhere", edgeName: radio.edgeName };
      if (radio?.state === "changed") return { kind: "other-radio" };
      if (radio?.state === "attached") {
        if (!observer) return null;
        send({ type: "phase", phase: "observer" });
        const done = await reached(
          deviceObserverAction({ radioId: radio.radioId, region, brokerIds, services }),
        );
        return done.ok ? null : { kind: "observer", message: done.message };
      }
      if (Date.now() > until)
        return observer ? { kind: "observer", message: "The device’s radio did not show up in time." } : null;
      await delay(1_000);
    }
  }

  async function install(from: Wizard) {
    const [at, firmware] = [ports.current, from.firmware];
    if (!at || !firmware || busy) return;
    // What the page shows, as this goes on: `w` is from when it began.
    let now = from;
    const send = (e: WizardEvent) => {
      now = reduce(now, e);
      dispatch(e);
    };
    setBusy("installing");
    try {
      if (!now.written) {
        const { sha256 } = now.keep ? firmware.app : firmware.merged;
        const bytes = files.current.get(sha256) ?? (await firmwareFile(sha256));
        files.current.set(sha256, bytes);
        const { chip } = firmware.board;
        const hooks = {
          writing: () => send({ type: "writing" }),
          progress: ({ percent }: { percent?: number }) => send({ type: "percent", percent: percent ?? 0 }),
        };
        if (now.keep)
          await writeEsp32(
            at,
            at.path,
            { platform: "esp32", chip, app: bytes, merged: false },
            hooks,
            browserMd5,
          );
        else await eraseAndWrite(at, at.path, { chip, bytes }, hooks, browserMd5);
        send({ type: "written" });
      }
      await setUpDevice(at, at.path, deviceSettings(now), () => deviceEdge(now), {
        step: (s) => send({ type: "phase", phase: PHASE[s] }),
        said: (text) => send({ type: "said", text }),
      });
      const { edgeId } = edge.current!;
      send({ type: "done", edgeId, notice: await atServer(now, edgeId, send) });
    } catch (error) {
      // A refused key is of no use again. Its edge is.
      if (error instanceof FlashError && error.code === "refused" && edge.current) edge.current.key = null;
      send({ type: "problem", problem: problemFrom(error, now, serverUrl) });
    } finally {
      setBusy(null);
    }
  }

  const begin = (type: "start" | "retry") => {
    const next = reduce(w, { type });
    if (next === w || busy) return;
    dispatch({ type });
    void install(next);
  };

  /** Takes the radio from the edge that has it, and then goes on where that stopped it. */
  async function moveHere() {
    const { edgeId } = w;
    if (!edgeId || busy) return;
    setBusy("moving");
    try {
      const data = new FormData();
      data.set("edgeId", edgeId);
      const moved = await reached(attachDeviceRadioAction(data));
      if (!moved?.ok) throw new Error(moved?.message);
      dispatch({ type: "done", edgeId, notice: await atServer(w, edgeId, dispatch) });
    } catch (error) {
      dispatch({ type: "problem", problem: problemFrom(error, w, serverUrl) });
    } finally {
      setBusy(null);
    }
  }

  return {
    busy,
    chooseAgain,
    connect: () => void connect(),
    start: () => begin("start"),
    retry: () => begin("retry"),
    moveHere: () => void moveHere(),
    another: () => {
      edge.current = null;
      newEdgeId.current = null;
      ports.current = null;
      dispatch({ type: "reset" });
    },
  };
}
export type Device = ReturnType<typeof useDevice>;
