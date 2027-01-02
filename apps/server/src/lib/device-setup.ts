// The steps of setting up a device in the browser: what was found on it, what its owner chose, how far
// the installation is and what stopped it. Pure. The page draws it; use-device.ts talks to the device.
import { RADIO_PRESETS } from "@atalaya/driver-meshcore";
import { FlashError, type DeviceNow, type DeviceSettings } from "@atalaya/flash";
import { PortInUse } from "@atalaya/flash/web-serial";
import { observerRegionSchema, wifiSchema } from "@atalaya/protocol";
import { z } from "zod";
import type { OfferedFirmware } from "@/server/services/device-setup";

export type Step = "device" | "settings" | "review" | "install" | "done";
export type Phase = "erasing" | "writing" | "restarting" | "settings" | "wifi" | "atalaya" | "observer";

/** What is on the cable. */
export interface Found {
  chip: string;
  /** Whether the program fits without erasing the settings. */
  canKeep: boolean;
  whyNot?: string;
  /** Null: no MeshCore that answers. */
  now: DeviceNow | null;
}

export interface Form {
  ssid: string;
  password: string;
  name: string;
  /** One of RADIO_PRESETS, "own", or "" for not chosen. */
  preset: string;
  own: { freqMHz: string; bwKHz: string; sf: string; cr: string };
  observer: boolean;
  region: string;
  brokerIds: string[];
  /** Known services by name, whose brokers are added. */
  services: string[];
  /** Null: a new edge, named after the device. */
  edgeId: string | null;
}

export type Problem =
  | { kind: "no-serial" | "port-in-use" | "port-dropped" | "no-console" | "other-radio" }
  | { kind: "no-https"; url: string }
  | { kind: "no-answer"; hint: string }
  | { kind: "wrong-board"; chip: string; board: string; expected: string }
  /** Null: not while it was being written. */
  | { kind: "unplugged"; percent: number | null }
  | { kind: "setting"; setting: string }
  | { kind: "no-wifi"; ssid: string }
  | { kind: "certificate"; host: string }
  | { kind: "refused" | "not-online"; status: string }
  | { kind: "elsewhere"; edgeName: string }
  | { kind: "observer" | "failed"; message: string };

export interface Wizard {
  step: Step;
  offered: OfferedFirmware[];
  firmware: OfferedFirmware | null;
  found: Found | null;
  /** Replace only the program. */
  keep: boolean;
  /** Why it cannot be kept. */
  mustErase: string | null;
  form: Form;
  /** The owner says that it is this board. */
  confirmed: boolean;
  phase: Phase;
  percent: number;
  /** Something on the device was changed. */
  begun: boolean;
  /** All of the firmware is on it: what fails from here on needs no writing again. */
  written: boolean;
  log: string[];
  edgeId: string | null;
  /** In the last step: what is left to do. */
  problem: Problem | null;
}

export type WizardEvent =
  | { type: "board"; id: string }
  | { type: "found"; found: Found }
  | { type: "keep"; keep: boolean }
  | { type: "edit"; form: Partial<Form> }
  | { type: "next" | "back" | "start" | "writing" | "written" | "retry" | "reset" | "clear" }
  | { type: "confirm"; sure: boolean }
  | { type: "phase"; phase: Phase }
  | { type: "percent"; percent: number }
  | { type: "said"; text: string }
  | { type: "problem"; problem: Problem }
  | { type: "done"; edgeId: string; notice: Problem | null };

const MAX_NAME_BYTES = 31;
/** What the firmware has room for, with the byte that ends it. */
const MAX_SSID = 31;
const MAX_BROKERS = 5;
const MAX_LOG_LINES = 200;

const utf8 = (text: string) => new TextEncoder().encode(text).length;

export const deviceNameSchema = z
  .string()
  .trim()
  .min(1, "Give the device a name.")
  .refine(
    (s) => utf8(s) <= MAX_NAME_BYTES,
    `Keep the name to ${MAX_NAME_BYTES} characters. Accents count twice.`,
  )
  .refine((s) => !/[[\]\\:,?*]/.test(s), "The name cannot have any of these: [ ] \\ : , ? *")
  .refine((s) => !/\p{Cc}/u.test(s), "The name cannot have line breaks or tabs.");

/** The ranges the firmware takes. */
const number = z
  .string()
  .trim()
  .regex(/^\d+(\.\d+)?$/)
  .transform(Number);
const ownRadioSchema = z.object({
  freqMHz: number.pipe(z.number().min(150).max(2500)),
  bwKHz: number.pipe(z.number().min(7).max(500)),
  sf: number.pipe(z.number().int().min(5).max(12)),
  cr: number.pipe(z.number().int().min(5).max(8)),
});

export type FormErrors = Partial<
  Record<"ssid" | "password" | "name" | "preset" | "own" | "region" | "brokers", string>
>;

export function formErrors({ form }: Wizard): FormErrors {
  const out: FormErrors = {};
  if (!form.ssid) out.ssid = "Enter the network's name.";
  else if (form.ssid.length > MAX_SSID) out.ssid = `The device takes names of up to ${MAX_SSID} characters.`;
  else if (!wifiSchema.shape.ssid.safeParse(form.ssid).success)
    out.ssid = "The device takes only English letters, digits and common signs here.";
  if (!wifiSchema.shape.password.safeParse(form.password).success)
    out.password = "The device takes up to 63 English letters, digits and common signs here.";
  const name = deviceNameSchema.safeParse(form.name);
  if (!name.success) out.name = name.error.issues[0]!.message;
  if (form.preset === "own") {
    if (!ownRadioSchema.safeParse(form.own).success)
      out.own =
        "Enter 150 to 2500 MHz, 7 to 500 kHz, a spreading factor of 5 to 12 and a coding rate of 5 to 8.";
  } else if (!RADIO_PRESETS.some((p) => p.id === form.preset))
    out.preset = "Choose the one your network uses.";
  if (form.observer) {
    const region = observerRegionSchema.safeParse(form.region);
    // Devices do not take TEST, which computers do.
    if (!region.success || region.data === "TEST")
      out.region = "Enter the nearest airport's three-letter code, such as AUS.";
    const chosen = form.brokerIds.length + form.services.length;
    if (!chosen) out.brokers = "Choose at least one broker.";
    else if (chosen > MAX_BROKERS) out.brokers = `The device can publish to ${MAX_BROKERS} brokers at most.`;
  }
  return out;
}

/** What goes to the device. Of a form without errors. */
export function deviceSettings({ form }: Wizard): DeviceSettings {
  const preset = RADIO_PRESETS.find((p) => p.id === form.preset);
  const { freqMHz, bwKHz, sf, cr } = preset ?? ownRadioSchema.parse(form.own);
  return {
    name: deviceNameSchema.parse(form.name),
    radio: { freqMHz, bwKHz, sf, cr },
    wifi: { ssid: form.ssid, password: form.password },
  };
}

/** `newId`: the id a new edge gets. The same one each time, so that asking again does not make another. */
export const edgeTarget = (
  { form }: Wizard,
  newId: string,
): { edgeId: string } | { name: string; id: string } =>
  form.edgeId ? { edgeId: form.edgeId } : { name: deviceNameSchema.parse(form.name), id: newId };

export function initial(offered: OfferedFirmware[]): Wizard {
  return {
    step: "device",
    offered,
    firmware: offered[0] ?? null,
    found: null,
    keep: false,
    mustErase: null,
    form: {
      ssid: "",
      password: "",
      name: "",
      preset: "",
      own: { freqMHz: "", bwKHz: "", sf: "", cr: "" },
      observer: false,
      region: "",
      brokerIds: [],
      services: [],
      edgeId: null,
    },
    confirmed: false,
    phase: "writing",
    percent: 0,
    begun: false,
    written: false,
    log: [],
    edgeId: null,
    problem: null,
  };
}

/** The frequency that is on the device, as the form has it. */
function radioOf(now: DeviceNow | null): Partial<Form> {
  const [freqMHz, bwKHz, sf, cr] = (now?.radio ?? "").split(",").map(Number);
  if (!freqMHz || !bwKHz || !sf || !cr) return {};
  const preset = RADIO_PRESETS.find(
    (p) => p.freqMHz === freqMHz && p.bwKHz === bwKHz && p.sf === sf && p.cr === cr,
  );
  if (preset) return { preset: preset.id };
  return {
    preset: "own",
    own: { freqMHz: String(freqMHz), bwKHz: String(bwKHz), sf: String(sf), cr: String(cr) },
  };
}

function onFound(w: Wizard, found: Found): Wizard {
  const board = w.firmware?.board;
  if (!board) return w;
  if (found.chip !== board.chip)
    return {
      ...w,
      found: null,
      problem: { kind: "wrong-board", chip: found.chip, board: board.label, expected: board.chip },
    };
  const mustErase = found.canKeep
    ? null
    : (found.whyNot ?? "The new program does not fit next to its settings.");
  return {
    ...w,
    found,
    // One that is silent can still have settings: in its update mode, or half installed. Its owner knows.
    keep: !mustErase && !!found.now,
    mustErase,
    form: { ...w.form, ...(found.now?.name ? { name: found.now.name } : {}), ...radioOf(found.now) },
    problem: null,
  };
}

const firstPhase = (w: Wizard): Phase => (w.keep ? "writing" : "erasing");

const ORDER: Step[] = ["device", "settings", "review"];

export function reduce(w: Wizard, e: WizardEvent): Wizard {
  switch (e.type) {
    case "board": {
      const firmware = w.offered.find((o) => o.board.id === e.id);
      if (w.step !== "device" || !firmware) return w;
      return { ...w, firmware, found: null, keep: false, mustErase: null, problem: null };
    }
    case "found":
      return w.step === "device" ? onFound(w, e.found) : w;
    case "keep":
      return w.step === "device" && !w.mustErase ? { ...w, keep: e.keep } : w;
    case "edit":
      if (w.step === "settings") return { ...w, form: { ...w.form, ...e.form } };
      if (w.step === "install" && w.problem?.kind === "no-wifi") {
        const { ssid = w.form.ssid, password = w.form.password } = e.form;
        return { ...w, form: { ...w.form, ssid, password } };
      }
      return w;
    case "next":
      if (w.step === "device" && w.found) return { ...w, step: "settings", problem: null };
      if (w.step === "settings" && !Object.keys(formErrors(w)).length)
        return { ...w, step: "review", confirmed: false };
      return w;
    case "back":
      if (w.step === "install")
        return w.problem && !w.begun ? { ...w, step: "review", confirmed: false, problem: null } : w;
      return { ...w, step: ORDER[ORDER.indexOf(w.step) - 1] ?? w.step };
    case "confirm":
      return w.step === "review" ? { ...w, confirmed: e.sure } : w;
    case "start":
      return w.step === "review" && w.confirmed
        ? { ...w, step: "install", phase: firstPhase(w), percent: 0, log: [], problem: null }
        : w;
    case "writing":
      return { ...w, begun: true };
    case "written":
      return { ...w, written: true, percent: 100 };
    case "phase":
      return { ...w, phase: e.phase };
    case "percent":
      // The first one comes once the chip is erased, which it does not report on.
      return { ...w, phase: "writing", percent: e.percent };
    case "said":
      return { ...w, log: [...w.log, e.text].slice(-MAX_LOG_LINES) };
    case "problem":
      return { ...w, problem: e.problem };
    case "clear":
      return { ...w, problem: null };
    case "retry": {
      if (w.step !== "install" || !w.problem) return w;
      const { ssid, password } = formErrors(w);
      if (ssid || password) return w;
      return w.written
        ? { ...w, phase: "restarting", problem: null }
        : { ...w, phase: firstPhase(w), percent: 0, problem: null };
    }
    case "done":
      return { ...w, step: "done", edgeId: e.edgeId, problem: e.notice };
    case "reset":
      return initial(w.offered);
  }
}

/** What an error means to the owner. `url` is the server's, as the device reaches it. */
export function problemFrom(error: unknown, w: Wizard, url: string): Problem {
  if (error instanceof PortInUse) return { kind: "port-in-use" };
  if (error instanceof FlashError)
    switch (error.code) {
      case "no-update-mode":
        return { kind: "no-answer", hint: w.firmware?.board.bootHint ?? "" };
      case "port-dropped":
        return { kind: "port-dropped" };
      case "unplugged":
        return { kind: "unplugged", percent: w.begun && !w.written ? w.percent : null };
      case "no-console":
        return { kind: "no-console" };
      case "setting":
        return { kind: "setting", setting: error.detail ?? "" };
      case "wifi":
        return { kind: "no-wifi", ssid: w.form.ssid };
      case "refused":
        return { kind: "refused", status: error.detail ?? "" };
      case "not-online":
        return /certificate could not be checked/.test(error.detail ?? "")
          ? { kind: "certificate", host: new URL(url).host }
          : { kind: "not-online", status: error.detail ?? "" };
    }
  return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
}

const SETTING_LABEL: Record<string, string> = {
  name: "name",
  radio: "frequency",
  "wifi.ssid": "Wi-Fi network",
  "wifi.pwd": "Wi-Fi password",
  "atalaya.url": "server address",
  "atalaya.key": "API key",
};

/** `again`: trying once more can help. */
export function problemText(p: Problem): { title: string; text: string; again: boolean } {
  const t = (title: string, text: string, again = true) => ({ title, text, again });
  const says = (status: string) => (status ? ` It says: ${status}.` : "");
  switch (p.kind) {
    case "no-serial":
      return t(
        "This browser cannot reach USB devices",
        "Open this page in Chrome, Edge or Firefox on a computer. Or install the firmware another way and type the lines yourself.",
        false,
      );
    case "no-https":
      return t(
        "Devices need an https:// address",
        `This server is at ${p.url}. The device only connects to an encrypted address with a public certificate.`,
        false,
      );
    case "no-answer":
      return t("The device did not answer", p.hint);
    case "wrong-board":
      return t(
        `This is not a ${p.board}`,
        `The chip is an ${p.chip}, and a ${p.board} has an ${p.expected}. Nothing was changed.`,
        false,
      );
    case "port-in-use":
      return t(
        "The device is in use",
        "Another tab or program is using it, or this computer does not let the browser. Close programs such as the MeshCore flasher, then try again.",
      );
    case "port-dropped":
      return t(
        "Plug the device in again",
        "The browser cannot read from it, often because another program such as esptool used it before. Unplug it, plug it in again, then choose it once more.",
      );
    case "unplugged":
      return p.percent === null
        ? t("The cable came out", "Plug the device in again, then try again.")
        : t(
            p.percent ? `The cable came out at ${p.percent}%` : "The cable came out",
            "The device will not start until this is finished. Plug it in again and the installation starts over.",
          );
    case "no-console":
      return t(
        "The device does not answer",
        "The firmware is installed. Press its RST button or plug it in again, then try again.",
      );
    case "setting":
      return t(
        `The device did not take its ${SETTING_LABEL[p.setting] ?? p.setting}`,
        "The firmware is installed. Press its RST button, then try again.",
      );
    case "no-wifi":
      return t(
        `It did not join “${p.ssid}”`,
        "The firmware is installed. Check the name and password, and that the network is 2.4 GHz.",
      );
    case "certificate":
      return t(
        "The device could not check this server’s certificate",
        `It is on Wi-Fi and reached ${p.host}. The certificate must come from a public authority.`,
      );
    case "refused":
      return p.status.startsWith("version")
        ? t(
            "This firmware and this server do not fit together",
            `Update the Atalaya server, then set up the device again.${says(p.status)}`,
            false,
          )
        : t("Atalaya does not take the device’s key", `Trying again gives it a new one.${says(p.status)}`);
    case "not-online":
      return t(
        "The device does not reach Atalaya",
        `It is on Wi-Fi. Check that this network lets it out to the internet.${says(p.status)}`,
      );
    case "elsewhere":
      return t(
        "This radio is on another edge",
        `${p.edgeName} has a radio with this key. Move it here and its repeaters stay enrolled.`,
        false,
      );
    case "other-radio":
      return t(
        "This edge still has its old radio",
        "The device has another key than the radio attached here. Remove the old radio on the edge’s page, then attach this one.",
        false,
      );
    case "observer":
      return t("The observer is still off", `${p.message} You can turn it on from the radio’s page.`, false);
    case "failed":
      return t("That did not work", p.message);
  }
}
