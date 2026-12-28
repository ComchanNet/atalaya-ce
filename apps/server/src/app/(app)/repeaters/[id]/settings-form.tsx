"use client";
import {
  describeRegionChanges,
  describeRegions,
  flattenRegions,
  parseRegions,
  type ConfigFieldDescriptor,
  type ConfigValue,
  type ConfigValues,
} from "@atalaya/driver-core";
import type { Route } from "next";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Tabs } from "radix-ui";
import { useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { atStep } from "@/lib/format";
import { pointOf } from "@/lib/map-point";
import { SETTINGS_TABS, tabOfAddress, tabOfGroup, type SettingsTab } from "@/lib/settings-tabs";
import { cn } from "@/lib/utils";
import { applyDeviceConfigAction } from "../../edges/device-actions";
import { applyConfigAction, type ApplyConfigState } from "../actions";
import { LocationPicker, type PickerMap } from "./location-picker";
import { RegionsEditor, sameRegions } from "./regions-editor";

export interface FieldView extends ConfigFieldDescriptor {
  /** Why it cannot be edited here (shown instead of an input), or its read state. */
  readState: "ok" | "unsupported" | "missing";
  readLabel?: string;
  /** Why the read failed, when the repeater said. */
  readDetail?: string;
  /** Set when this person may not change the field, e.g. radio settings for an Editor. */
  locked?: string;
}

type Edit = string | boolean;

/** A value as the form shows it: numbers no more precise than the field's step. */
const text = (f: FieldView, v: Edit | ConfigValue): string =>
  typeof v === "number" ? atStep(v, f.step) : String(v);

const initialOf = (f: FieldView, v: ConfigValue | undefined): Edit =>
  f.type === "boolean" ? v === true : f.writeOnly || v === undefined ? "" : text(f, v);

function changed(f: FieldView, edit: Edit | undefined, base: ConfigValue | undefined): boolean {
  if (edit === undefined) return false;
  if (f.writeOnly) return edit !== "";
  if (f.type === "boolean") return edit !== (base === true);
  if (f.type === "regions") return !sameRegions(String(edit), base === undefined ? undefined : String(base));
  const typed = String(edit).trim();
  if (f.type === "number") return typed === "" || Number(typed) !== Number(text(f, Number(base)));
  if (f.type === "select" && typeof base === "number") return typed === "" || Number(typed) !== base;
  return typed !== String(base ?? "");
}

function shown(f: FieldView, v: Edit | ConfigValue | undefined): string {
  if (v === undefined || v === "") return nothing(f);
  if (f.writeOnly) return "••••••";
  if (f.type === "boolean") return v === true ? "On" : "Off";
  if (f.type === "regions") return describeRegions(String(v));
  return f.unit ? `${text(f, v)} ${f.unit}` : text(f, v);
}

/** What a field shows when nothing is set. */
const nothing = (f: FieldView) => (f.allowEmpty ? "None" : "—");

/** The region names a field may choose from: those of the `regions` field it names, as edited. */
function regionChoices(text: string | undefined): string[] {
  try {
    return text === undefined ? [] : flattenRegions(parseRegions(text)).map((r) => r.name);
  } catch {
    return [];
  }
}

export function SettingsForm({
  target,
  name,
  radioName,
  snapshotId,
  values,
  fields,
  canWrite,
  map,
  paused,
  general,
  history,
  observer,
  cli,
}: {
  /** A repeater, or the radio of a device that runs the edge itself. */
  target: { repeaterId: string } | { radioId: string };
  name: string;
  /** The radio that reaches a repeater. */
  radioName?: string;
  snapshotId: string;
  values: ConfigValues;
  fields: FieldView[];
  canWrite: boolean;
  /** For setting the coordinates on a map; null when the server has no map images. */
  map: PickerMap | null;
  /** Why changes cannot be sent right now (a read or a change is running), if so. */
  paused?: string;
  /** What General shows below the save bar, which does not save it. */
  general?: ReactNode;
  /** The History tab. */
  history?: ReactNode;
  /** The tabs only a device has. They save and send for themselves. */
  observer?: ReactNode;
  cli?: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  // The snapshot the edits were made against; while nothing is edited, the latest one.
  const [base, setBase] = useState<{ id: string; values: ConfigValues } | null>(null);
  const [review, setReview] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [result, setResult] = useState<ApplyConfigState>(null);
  const [pending, start] = useTransition();
  // Bumped to start editors that keep their own state (region scopes) over again.
  const [generation, setGeneration] = useState(0);

  const current = base ?? { id: snapshotId, values };
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const dirty = fields.filter((f) => changed(f, edits[f.key], current.values[f.key]));
  const dangerous = dirty.filter((f) => f.danger === "dangerous");
  const stale = base !== null && base.id !== snapshotId;
  const groups = [...new Set(fields.map((f) => f.group))];
  const errors = result?.fieldErrors ?? {};

  /** What a tab shows in place of settings. */
  const panels: Partial<Record<SettingsTab, ReactNode>> = { history, observer, cli };
  const tabs = SETTINGS_TABS.filter(
    ({ key }) => key === "general" || !!panels[key] || groups.some((g) => tabOfGroup(g) === key),
  );
  // The open tab is kept here, so that switching needs no connection; a new address opens its own.
  const asked = tabOfAddress(params);
  const [opened, setOpened] = useState({ tab: asked, asked });
  if (opened.asked !== asked) setOpened({ tab: asked, asked });
  const open = (key: string) => setOpened({ tab: key as SettingsTab, asked });
  const tab = tabs.some((t) => t.key === opened.tab) ? opened.tab : "general";

  // The address follows once nothing is unsaved: a navigation that fails loads the page anew, and the
  // edits with it. `history.replaceState` is no way around it: after it changes the query, the
  // router's next refresh does the same.
  const unsaved = dirty.length > 0;
  useEffect(() => {
    if (unsaved || opened.tab === asked) return;
    const next = new URLSearchParams(params);
    next.set("section", opened.tab);
    router.replace(`${pathname}?${next}` as Route, { scroll: false });
  }, [unsaved, opened.tab, asked, params, pathname, router]);

  // On a phone the open tab may be past the edge of the strip.
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = strip.current;
    const active = list?.querySelector<HTMLElement>("[data-state=active]");
    if (list && active) list.scrollLeft = active.offsetLeft - (list.clientWidth - active.offsetWidth) / 2;
  }, [tab]);

  const reviewTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!review) return;
    reviewTitle.current?.parentElement?.scrollIntoView({ block: "nearest" });
    reviewTitle.current?.focus({ preventScroll: true });
  }, [review]);

  const edit = (key: string, value: Edit) => {
    if (!base) setBase({ id: snapshotId, values });
    setEdits((e) => ({ ...e, [key]: value }));
    setResult(null);
  };
  const reset = () => {
    setGeneration((g) => g + 1);
    setEdits({});
    setBase(null);
    setReview(false);
    setConfirm("");
  };
  const submit = () =>
    start(async () => {
      const input = {
        baseSnapshotId: current.id,
        values: Object.fromEntries(dirty.map((f) => [f.key, edits[f.key]!])),
        ...(dangerous.length ? { confirm } : {}),
      };
      const r =
        "radioId" in target
          ? await applyDeviceConfigAction({
              ...input,
              ...target,
              // Only a device's latest settings are kept, so what was edited goes along.
              base: Object.fromEntries(
                dirty.flatMap((f) => {
                  const was = current.values[f.key];
                  return was === undefined ? [] : [[f.key, was]];
                }),
              ),
            })
          : await applyConfigAction({ ...input, ...target });
      setResult(r);
      if (r?.ok) reset();
      if (r?.conflicts) setReview(false);
      const refused = fields.filter((f) => r?.fieldErrors?.[f.key]).map((f) => tabOfGroup(f.group));
      if (refused.length && !refused.includes(tab)) open(refused[0]!);
      router.refresh();
    });
  /** After a conflict: keep the edits that do not clash, on top of the latest settings. */
  const rebase = () => {
    const clashing = new Set(result?.conflicts?.map((c) => c.key));
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([k]) => !clashing.has(k))));
    setGeneration((g) => g + 1);
    setBase({ id: snapshotId, values });
    setResult(null);
  };

  const onDevice = "radioId" in target;
  const how = onDevice
    ? `sets each changed value on ${name}`
    : `sends each changed value to ${name} as CLI commands over LoRa through ${radioName}`;
  const canEdit = (f: FieldView) => canWrite && !f.locked && f.readState === "ok";
  const formValue = (f: FieldView) => edits[f.key] ?? initialOf(f, current.values[f.key]);
  const [lat, lon] = [byKey.get("lat"), byKey.get("lon")];
  const picker =
    map && lat && lon && canEdit(lat) && canEdit(lon) ? (
      <LocationPicker
        name={name}
        value={pointOf(formValue(lat), formValue(lon))}
        map={map}
        onPick={(p) => {
          for (const [f, v] of [
            [lat, p.lat],
            [lon, p.lon],
          ] as const)
            if (Number(formValue(f)) !== v) edit(f.key, String(v));
        }}
      />
    ) : null;

  const groupCard = (g: string) => (
    <fieldset key={g} className="rounded-[20px] border border-border bg-card px-5 pb-3 pt-1">
      <legend className="px-1 font-display text-base font-semibold">{g}</legend>
      <div className="divide-y divide-border-soft">
        {fields
          .filter((f) => f.group === g)
          .map((f) => {
            const id = `cfg-${f.key}`;
            const isDirty = dirty.includes(f);
            const editable = canEdit(f);
            const value = formValue(f);
            if (f.type === "regions")
              return (
                <div key={f.key} className="grid gap-2 py-2.5">
                  <div className="text-sm">
                    <span className="font-medium">{f.label}</span>
                    {isDirty ? (
                      <Badge variant="primary" dot={false} className="ml-2 align-middle">
                        Changed
                      </Badge>
                    ) : null}
                    {f.help ? <span className="block text-xs text-muted-foreground">{f.help}</span> : null}
                    {errors[f.key] ? (
                      <span className="block text-xs text-destructive-fg">{errors[f.key]}</span>
                    ) : null}
                  </div>
                  {f.readState === "unsupported" ? (
                    <span className="text-sm text-muted-foreground">Not on this firmware</span>
                  ) : f.readState === "missing" ? (
                    <span className="text-sm text-warning-fg">
                      {f.readLabel ?? "Not read"}
                      {f.readDetail ? `: ${f.readDetail}` : ""}
                      {f.readDetail && /cannot be read in full/.test(f.readDetail)
                        ? ""
                        : ". Re-read the settings to change them."}
                    </span>
                  ) : editable ? (
                    <RegionsEditor
                      key={`${generation}:${current.id}`}
                      value={String(value)}
                      onChange={(t) => edit(f.key, t)}
                      maxRegions={f.max ?? 32}
                      maxName={f.maxLength ?? 30}
                      invalid={!!errors[f.key]}
                    />
                  ) : (
                    <pre className="overflow-x-auto rounded-xl border border-border bg-surface px-4 py-3 font-mono text-[13px]">
                      {String(current.values[f.key] ?? "")}
                    </pre>
                  )}
                </div>
              );
            return (
              <div
                key={f.key}
                className="grid gap-x-4 gap-y-1.5 py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,240px)] sm:items-center"
              >
                <div className="text-sm">
                  <label htmlFor={editable ? id : undefined} className="font-medium">
                    {f.label}
                  </label>
                  {f.danger === "dangerous" ? (
                    <Badge variant="warning" dot={false} className="ml-2 align-middle">
                      Needs confirmation
                    </Badge>
                  ) : null}
                  {isDirty ? (
                    <Badge variant="primary" dot={false} className="ml-2 align-middle">
                      Changed
                    </Badge>
                  ) : null}
                  {f.help || f.locked ? (
                    <span className="block text-xs text-muted-foreground">
                      {[f.help, f.locked].filter(Boolean).join(" ")}
                    </span>
                  ) : null}
                  {errors[f.key] ? (
                    <span className="block text-xs text-destructive-fg">{errors[f.key]}</span>
                  ) : null}
                </div>
                <div className="sm:text-right">
                  {f.readState === "unsupported" ? (
                    <span className="text-sm text-muted-foreground">Not on this firmware</span>
                  ) : f.readState === "missing" && !f.writeOnly ? (
                    <span className="text-sm text-warning-fg" title={f.readDetail}>
                      {f.readLabel ?? "Not read"}
                    </span>
                  ) : !editable ? (
                    <span className="text-sm font-medium">{shown(f, current.values[f.key])}</span>
                  ) : f.type === "boolean" ? (
                    <button
                      id={id}
                      type="button"
                      role="switch"
                      aria-checked={value === true}
                      onClick={() => edit(f.key, !(value === true))}
                      className={cn(
                        "relative inline-flex h-6 w-11 items-center rounded-full transition-colors",
                        value === true ? "bg-primary" : "bg-input",
                      )}
                    >
                      <span className="sr-only">{value === true ? "On" : "Off"}</span>
                      <span
                        className={cn(
                          "inline-block size-5 rounded-full bg-white shadow transition-transform",
                          value === true ? "translate-x-[22px]" : "translate-x-0.5",
                        )}
                      />
                    </button>
                  ) : f.optionsFrom ? (
                    <Select
                      id={id}
                      value={String(value)}
                      onChange={(e) => edit(f.key, e.target.value)}
                      aria-invalid={!!errors[f.key]}
                    >
                      <option value="">None</option>
                      {[
                        ...new Set([
                          ...regionChoices(
                            (edits[f.optionsFrom] as string | undefined) ??
                              (current.values[f.optionsFrom] as string | undefined),
                          ),
                          ...(value ? [String(value)] : []),
                        ]),
                      ].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </Select>
                  ) : f.type === "select" ? (
                    <Select
                      id={id}
                      value={String(value)}
                      onChange={(e) => edit(f.key, e.target.value)}
                      aria-invalid={!!errors[f.key]}
                    >
                      {(f.options ?? []).map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                          {f.unit ? ` ${f.unit}` : ""}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <div className="relative">
                      <Input
                        id={id}
                        type={f.type === "number" ? "number" : f.writeOnly ? "password" : "text"}
                        inputMode={f.type === "number" ? "decimal" : undefined}
                        value={String(value)}
                        min={f.min}
                        max={f.max}
                        step={f.step ?? "any"}
                        maxLength={f.maxLength}
                        autoComplete="off"
                        placeholder={f.writeOnly ? "Unchanged" : undefined}
                        onChange={(e) => edit(f.key, e.target.value)}
                        aria-invalid={!!errors[f.key]}
                        className={cn(f.unit && "pr-14")}
                      />
                      {f.unit ? (
                        <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-muted-foreground">
                          {f.unit}
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        {picker && lon?.group === g ? <div className="py-2.5 sm:text-right">{picker}</div> : null}
      </div>
    </fieldset>
  );

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      {result?.message ? (
        <Alert variant={result.ok ? "success" : "destructive"}>
          {result.message}
          {result.conflicts?.length ? (
            <>
              <ul className="mt-2 list-disc pl-5">
                {result.conflicts.map((c) => {
                  const f = byKey.get(c.key);
                  return (
                    <li key={c.key}>
                      {c.label}: you saw {f ? shown(f, c.base ?? undefined) : String(c.base)}, it is now{" "}
                      <strong>{f ? shown(f, c.current ?? undefined) : String(c.current)}</strong>, you asked
                      for {f ? shown(f, c.yours) : String(c.yours)}.
                    </li>
                  );
                })}
              </ul>
              <Button variant="outline" size="sm" className="mt-2" onClick={rebase}>
                Use the latest values for these
              </Button>
            </>
          ) : null}
        </Alert>
      ) : null}
      {stale && !result?.conflicts ? (
        <Alert variant="info" className="flex flex-wrap items-center justify-between gap-3">
          <span>
            The settings were read again while you were editing. Your edits are kept; a clash with a newer
            value is shown before anything is sent.
          </span>
          <Button variant="outline" size="sm" onClick={reset}>
            Discard my edits
          </Button>
        </Alert>
      ) : null}

      <Tabs.Root value={tab} onValueChange={open} className="grid min-w-0 gap-4">
        <Tabs.List
          ref={strip}
          aria-label="Device Settings"
          className="relative flex gap-1 overflow-x-auto rounded-2xl border border-border bg-card p-1"
        >
          {tabs.map(({ key, label }) => {
            const count = dirty.filter((f) => tabOfGroup(f.group) === key).length;
            const refused = fields.some((f) => errors[f.key] && tabOfGroup(f.group) === key);
            return (
              <Tabs.Trigger
                key={key}
                value={key}
                className="flex h-11 min-w-max flex-1 items-center justify-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[state=active]:bg-primary-soft data-[state=active]:text-primary-strong"
              >
                {label}
                {count ? (
                  <Badge
                    variant={refused ? "destructive" : "primary"}
                    dot={false}
                    className="px-2 text-[11px]"
                  >
                    {count}
                    <span className="sr-only">
                      {" "}
                      unsaved change{count === 1 ? "" : "s"}
                      {refused ? ", not accepted" : ""}
                    </span>
                  </Badge>
                ) : null}
              </Tabs.Trigger>
            );
          })}
        </Tabs.List>
        {/* Every tab stays in the page: the region editor keeps what was typed to itself. */}
        {tabs.map(({ key }) => (
          <Tabs.Content
            key={key}
            value={key}
            forceMount
            className="grid min-w-0 gap-4 rounded-[20px] outline-none focus-visible:ring-2 focus-visible:ring-ring data-[state=inactive]:hidden"
          >
            {panels[key] ?? groups.filter((g) => tabOfGroup(g) === key).map(groupCard)}
          </Tabs.Content>
        ))}
      </Tabs.Root>

      {/* Not on a device's own tabs, which it does not save. The others count what is unsaved. */}
      {canWrite && tab !== "observer" && tab !== "cli" ? (
        review && dirty.length ? (
          <div className="grid gap-3 rounded-[20px] border border-primary-selected bg-muted px-5 py-4">
            <h3 ref={reviewTitle} tabIndex={-1} className="font-display text-base font-semibold outline-none">
              Review {dirty.length} change{dirty.length === 1 ? "" : "s"}
            </h3>
            <ul className="grid gap-1.5 text-sm">
              {dirty.map((f) => (
                <li key={f.key} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{f.label}</span>
                  <span className="text-muted-foreground">{shown(f, current.values[f.key])}</span>
                  <span aria-hidden>→</span>
                  <span className="sr-only">to</span>
                  <span className="font-semibold">{shown(f, edits[f.key])}</span>
                  {f.needsReboot ? <span className="text-xs text-warning-fg">after a reboot</span> : null}
                  {f.type === "regions" ? (
                    <ul className="w-full list-disc pl-5 text-[13px] text-foreground-2">
                      {describeRegionChanges(String(current.values[f.key] ?? ""), String(edits[f.key])).map(
                        (c) => (
                          <li key={c}>{c}</li>
                        ),
                      )}
                    </ul>
                  ) : null}
                </li>
              ))}
            </ul>
            <p className="text-[13px] text-foreground-2">
              {onDevice
                ? `Each value is set on ${name}, and is then read back to check it.`
                : `Each value goes to ${name} as CLI commands over LoRa through ${radioName}, and is then read back to check it.`}
            </p>
            {dangerous.length ? (
              <div className="grid gap-1.5">
                <Alert variant="destructive">
                  {!onDevice
                    ? `Wrong radio settings take ${name} off the mesh after its next reboot, and then only someone at the site can fix it. Every node on the mesh must use the same values.`
                    : [
                        dangerous.some((f) => f.group === "Wi-Fi")
                          ? `With a wrong Wi-Fi network or password, ${name} cannot reach Atalaya after its next restart, and then only someone at the device can fix it.`
                          : "",
                        dangerous.some((f) => f.group !== "Wi-Fi")
                          ? `With wrong radio settings, ${name} hears no other node, and reaches none of the repeaters behind it.`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                </Alert>
                <label htmlFor="cfg-confirm" className="text-[13px] font-medium">
                  Type <span className="font-mono">{name}</span> to confirm
                </label>
                <Input
                  id="cfg-confirm"
                  value={confirm}
                  autoComplete="off"
                  onChange={(e) => setConfirm(e.target.value)}
                  aria-invalid={!!errors.confirm}
                  className="max-w-xs"
                />
                {errors.confirm ? (
                  <span className="text-xs text-destructive-fg">{errors.confirm}</span>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={submit}
                disabled={pending || !!paused || (dangerous.length > 0 && confirm.trim() !== name)}
              >
                {pending ? "Sending…" : `Apply ${dirty.length} change${dirty.length === 1 ? "" : "s"}`}
              </Button>
              <Button variant="outline" onClick={() => setReview(false)} disabled={pending}>
                Back to editing
              </Button>
            </div>
            {paused ? <p className="text-xs text-muted-foreground">{paused}</p> : null}
          </div>
        ) : tab === "history" && !dirty.length ? null : (
          <div className="sticky bottom-3 flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-border bg-card px-5 py-3 shadow-sm">
            <p className="text-[13px] text-muted-foreground">
              {paused
                ? paused
                : dirty.length
                  ? `${dirty.length} unsaved change${dirty.length === 1 ? "" : "s"}. Saving ${how}.`
                  : `Saving ${how}. ${onDevice ? "Radio and Wi-Fi changes apply after a restart." : "Radio changes apply after a reboot."}`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={reset} disabled={!dirty.length && !base}>
                Discard
              </Button>
              <Button onClick={() => setReview(true)} disabled={!dirty.length || !!paused}>
                Save changes
              </Button>
            </div>
          </div>
        )
      ) : null}
      {general ? (
        <div className={cn("grid gap-4 empty:hidden", tab !== "general" && "hidden")}>{general}</div>
      ) : null}
    </div>
  );
}
