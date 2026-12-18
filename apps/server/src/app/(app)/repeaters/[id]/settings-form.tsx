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
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { atStep } from "@/lib/format";
import { cn } from "@/lib/utils";
import { applyConfigAction, type ApplyConfigState } from "../actions";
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
  repeaterId,
  repeaterName,
  radioName,
  snapshotId,
  values,
  fields,
  canWrite,
  paused,
}: {
  repeaterId: string;
  repeaterName: string;
  radioName: string;
  snapshotId: string;
  values: ConfigValues;
  fields: FieldView[];
  canWrite: boolean;
  /** Why changes cannot be sent right now (a read or a change is running), if so. */
  paused?: string;
}) {
  const router = useRouter();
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
      const r = await applyConfigAction({
        repeaterId,
        baseSnapshotId: current.id,
        values: Object.fromEntries(dirty.map((f) => [f.key, edits[f.key]!])),
        ...(dangerous.length ? { confirm } : {}),
      });
      setResult(r);
      if (r?.ok) reset();
      if (r?.conflicts) setReview(false);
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

  return (
    <div className="grid gap-4">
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

      {groups.map((g) => (
        <fieldset key={g} className="rounded-[20px] border border-border bg-card px-5 pb-3 pt-1">
          <legend className="px-1 font-display text-base font-semibold">{g}</legend>
          <div className="divide-y divide-border-soft">
            {fields
              .filter((f) => f.group === g)
              .map((f) => {
                const id = `cfg-${f.key}`;
                const isDirty = dirty.includes(f);
                const editable = canWrite && !f.locked && f.readState === "ok";
                const value = edits[f.key] ?? initialOf(f, current.values[f.key]);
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
                        {f.help ? (
                          <span className="block text-xs text-muted-foreground">{f.help}</span>
                        ) : null}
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
          </div>
        </fieldset>
      ))}

      {canWrite ? (
        review && dirty.length ? (
          <div className="grid gap-3 rounded-[20px] border border-primary-selected bg-muted px-5 py-4">
            <p className="font-display text-base font-semibold">
              Review {dirty.length} change{dirty.length === 1 ? "" : "s"}
            </p>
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
              Each value goes to {repeaterName} as CLI commands over LoRa through {radioName}, and is then
              read back to check it.
            </p>
            {dangerous.length ? (
              <div className="grid gap-1.5">
                <Alert variant="destructive">
                  Wrong radio settings take {repeaterName} off the mesh after its next reboot, and then only
                  someone at the site can fix it. Every node on the mesh must use the same values.
                </Alert>
                <label htmlFor="cfg-confirm" className="text-[13px] font-medium">
                  Type <span className="font-mono">{repeaterName}</span> to confirm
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
                disabled={pending || !!paused || (dangerous.length > 0 && confirm.trim() !== repeaterName)}
              >
                {pending ? "Sending…" : `Apply ${dirty.length} change${dirty.length === 1 ? "" : "s"}`}
              </Button>
              <Button variant="outline" onClick={() => setReview(false)} disabled={pending}>
                Back to editing
              </Button>
            </div>
            {paused ? <p className="text-xs text-muted-foreground">{paused}</p> : null}
          </div>
        ) : (
          <div className="sticky bottom-3 flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-border bg-card px-5 py-3 shadow-sm">
            <p className="text-[13px] text-muted-foreground">
              {paused
                ? paused
                : dirty.length
                  ? `${dirty.length} unsaved change${dirty.length === 1 ? "" : "s"}. Saving sends each changed value to ${repeaterName} as CLI commands over LoRa through ${radioName}.`
                  : `Saving sends each changed value to ${repeaterName} as CLI commands over LoRa through ${radioName}. Radio changes apply after a reboot.`}
            </p>
            <div className="flex gap-2">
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
    </div>
  );
}
