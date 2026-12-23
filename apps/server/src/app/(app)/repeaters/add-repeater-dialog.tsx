"use client";
import { Info, Plus, RefreshCw, Search, X } from "lucide-react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import Link from "next/link";
import { useActionState, useState, useTransition } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/input";
import { TimeAgo } from "@/components/time-ago";
import { attempt } from "@/lib/attempt";
import { cn } from "@/lib/utils";
import { addOptionsAction, addRepeaterAction, enrolAgainAction, refreshContactsAction } from "./actions";

export interface AddRadio {
  id: string;
  name: string;
  linkStatus: string;
  edgeName: string;
  contacts: { publicKey: string; name: string | null; lastAdvertAt: string | null; managed: boolean }[];
}

const HEX64 = /^[0-9a-fA-F]{64}$/;

const choice = (on: boolean) =>
  cn(
    "flex cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2",
    on ? "border-primary-selected bg-primary-soft" : "border-border bg-card hover:border-primary-selected",
  );

interface AddOptions {
  radios: AddRadio[];
  properties: { id: string; name: string }[];
}

type AddState = Awaited<ReturnType<typeof addRepeaterAction>>;

/** The radios and what they have heard are loaded when the dialog opens: they can be hundreds. */
export function AddRepeaterDialog() {
  const router = useRouter();
  const [options, setOptions] = useState<AddOptions | null>(null);
  const [loadError, setLoadError] = useState<string>();
  const { radios, properties } = options ?? { radios: [], properties: [] };
  // Added, but its password was not sent: the next try only logs in.
  const [added, setAdded] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [radioId, setRadioId] = useState("");
  const [mode, setMode] = useState<"contacts" | "key">("contacts");
  const [cq, setCq] = useState("");
  const [hideManaged, setHideManaged] = useState(true);
  const [picked, setPicked] = useState<string | null>(null);
  const [keyInput, setKeyInput] = useState("");
  const [keyName, setKeyName] = useState("");
  const [refreshing, startRefresh] = useTransition();

  const load = async () => {
    setLoadError(undefined);
    const r = await attempt(addOptionsAction);
    if (r.ok) setOptions({ radios: r.radios, properties: r.properties });
    else setLoadError(r.message);
  };

  const radio = radios.find((r) => r.id === radioId) ?? radios[0];
  const reset = () => {
    setStep(1);
    setPicked(null);
    setKeyInput("");
    setKeyName("");
    setCq("");
    setAdded(null);
  };

  const [state, action, pending] = useActionState(async (prev: AddState, fd: FormData): Promise<AddState> => {
    if (added) fd.set("repeaterId", added);
    const r: AddState = await attempt(() =>
      added ? enrolAgainAction(prev, fd) : addRepeaterAction(prev, fd),
    );
    const id = added ?? r?.repeaterId;
    if (r?.ok && id) {
      setOpen(false);
      reset();
      router.push(`/repeaters/${id}`);
    } else if (id) setAdded(id);
    return r;
  }, null);

  const needle = cq.trim().toLowerCase();
  const contacts = (radio?.contacts ?? []).filter(
    (c) =>
      (!hideManaged || !c.managed) &&
      (!needle || (c.name ?? "").toLowerCase().includes(needle) || c.publicKey.startsWith(needle)),
  );
  const key =
    mode === "contacts" ? picked : HEX64.test(keyInput.trim()) ? keyInput.trim().toLowerCase() : null;
  const pickedContact = radio?.contacts.find((c) => c.publicKey === key);
  const pickName = mode === "key" ? keyName.trim() || "New repeater" : (pickedContact?.name ?? "Repeater");
  const keyLen = keyInput.trim().length;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) void load();
        else reset();
      }}
    >
      <Dialog.Trigger asChild>
        <button
          type="button"
          aria-label="Add a repeater"
          title="Add a repeater"
          className="grid size-[52px] place-items-center rounded-full bg-primary text-primary-foreground shadow-[0_8px_20px_rgba(107,70,242,0.3)] hover:bg-primary-hover"
        >
          <Plus className="size-6" aria-hidden />
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgba(21,19,43,0.48)]" />
        <Dialog.Content
          aria-describedby="add-step"
          className="fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-48px)] w-[calc(100%-48px)] max-w-[560px] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[22px] bg-card shadow-dialog"
        >
          <form action={action} className="flex flex-col gap-5 p-6">
            <div className="flex items-start justify-between gap-3">
              <div>
                <Dialog.Title className="font-display text-2xl font-semibold tracking-[-0.01em]">
                  Add a repeater
                </Dialog.Title>
                <p id="add-step" className="mt-1 text-sm text-muted-foreground">
                  {step === 1 ? "Step 1 of 2 · Radio and repeater" : "Step 2 of 2 · Property and access"}
                </p>
              </div>
              <Dialog.Close
                aria-label="Close"
                className="grid size-9 place-items-center rounded-[10px] border border-border bg-card text-foreground-2"
              >
                <X className="size-4" aria-hidden />
              </Dialog.Close>
            </div>

            {loadError ? (
              <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-3">
                <span>{loadError}</span>
                <Button type="button" size="sm" variant="outline" onClick={() => void load()}>
                  Try again
                </Button>
              </Alert>
            ) : null}
            {!options ? (
              loadError ? null : (
                <p role="status" className="py-8 text-center text-sm text-muted-foreground">
                  Loading your radios…
                </p>
              )
            ) : radios.length === 0 ? (
              <Alert>Confirm a radio on one of your edges first. Repeaters are reached through it.</Alert>
            ) : step === 1 ? (
              <div className="flex flex-col gap-5">
                <fieldset className="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-2">
                  <legend className="mb-2 text-[13px] font-semibold">1 · Send from radio</legend>
                  {radios.map((r) => (
                    <label key={r.id} className={cn(choice(r.id === radio?.id), "min-h-12")}>
                      <input
                        type="radio"
                        name="pickRadio"
                        checked={r.id === radio?.id}
                        onChange={() => {
                          setRadioId(r.id);
                          setPicked(null);
                        }}
                        className="size-[18px] accent-primary"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-[13px] font-semibold">{r.name}</span>
                        <span className="text-xs text-muted-foreground">
                          {r.edgeName} · {r.contacts.length} heard
                        </span>
                      </span>
                      <span
                        aria-hidden
                        className={cn(
                          "size-2.5 rounded-full",
                          r.linkStatus === "connected" ? "bg-success" : "bg-neutral",
                        )}
                      />
                    </label>
                  ))}
                </fieldset>

                <fieldset className="flex flex-col gap-2.5">
                  <legend className="mb-2 text-[13px] font-semibold">2 · Choose the repeater</legend>
                  <div
                    role="group"
                    aria-label="How to find the repeater"
                    className="grid grid-cols-2 gap-1 rounded-xl border border-border p-1"
                  >
                    {(
                      [
                        ["contacts", "From contacts"],
                        ["key", "Enter public key"],
                      ] as const
                    ).map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={mode === m}
                        onClick={() => setMode(m)}
                        className={cn(
                          "min-h-9 rounded-[9px] text-[13px] font-medium",
                          mode === m
                            ? "bg-primary text-primary-foreground"
                            : "text-foreground-2 hover:bg-muted",
                        )}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {mode === "contacts" ? (
                    <div className="flex flex-col gap-2">
                      <div className="flex gap-2">
                        <label className="flex h-10 flex-1 items-center gap-2 rounded-[10px] border border-input px-3 text-muted-foreground">
                          <Search className="size-4 shrink-0" aria-hidden />
                          <span className="sr-only">Filter contacts</span>
                          <input
                            type="search"
                            value={cq}
                            onChange={(e) => setCq(e.target.value)}
                            placeholder="Filter by name or key"
                            autoComplete="off"
                            className="min-w-0 flex-1 border-0 bg-transparent text-foreground outline-none"
                          />
                        </label>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={refreshing || !radio}
                          title="Ask the radio for the repeaters it has heard"
                          onClick={() =>
                            startRefresh(async () => {
                              const fd = new FormData();
                              fd.set("radioId", radio!.id);
                              const r = await attempt(() => refreshContactsAction(fd));
                              if (r && !r.ok) return setLoadError(r.message);
                              await new Promise((r) => setTimeout(r, 1500));
                              await load();
                            })
                          }
                        >
                          <RefreshCw className={cn("size-4", refreshing && "animate-spin")} aria-hidden />
                          Refresh
                        </Button>
                      </div>
                      <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span>
                          {contacts.length} of {radio?.contacts.length ?? 0} repeaters heard by {radio?.name}
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={hideManaged}
                            onChange={(e) => setHideManaged(e.target.checked)}
                            className="size-4 accent-primary"
                          />
                          Hide already managed
                        </label>
                      </div>
                      <div className="flex max-h-[264px] flex-col overflow-y-auto rounded-xl border border-border">
                        {contacts.map((c) => (
                          <label
                            key={c.publicKey}
                            className={cn(
                              "flex min-h-[52px] items-center gap-2.5 border-b border-border-soft px-3 py-2 last:border-b-0",
                              c.managed ? "cursor-not-allowed opacity-60" : "cursor-pointer",
                              picked === c.publicKey && "bg-primary-soft",
                            )}
                          >
                            <input
                              type="radio"
                              name="pickContact"
                              checked={picked === c.publicKey}
                              disabled={c.managed}
                              onChange={() => setPicked(c.publicKey)}
                              className="size-[18px] accent-primary"
                            />
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="text-[13px] font-semibold">
                                {c.name ?? "Unnamed repeater"}
                              </span>
                              <span className="text-xs text-muted-foreground">
                                <span className="font-mono text-primary-strong">
                                  {c.publicKey.slice(0, 8)}
                                </span>
                                {" · heard "}
                                <TimeAgo date={c.lastAdvertAt} />
                              </span>
                            </span>
                            {c.managed ? (
                              <span className="whitespace-nowrap text-[11px] text-muted-foreground">
                                Already managed
                              </span>
                            ) : null}
                          </label>
                        ))}
                        {contacts.length === 0 ? (
                          <p className="px-3 py-5 text-center text-[13px] text-muted-foreground">
                            {radio?.contacts.length
                              ? "No contacts match. Try another name or key, or enter the public key instead."
                              : "This radio has not heard a repeater yet. Refresh, or enter the public key instead."}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2.5">
                      <label className="flex flex-col gap-1.5 text-[13px] font-medium">
                        Public key
                        <textarea
                          rows={3}
                          value={keyInput}
                          onChange={(e) => setKeyInput(e.target.value)}
                          placeholder="64 hex characters"
                          spellCheck={false}
                          aria-invalid={keyLen > 0 && !key}
                          className="resize-y break-all rounded-[10px] border border-input px-3 py-2.5 font-mono text-xs font-normal leading-normal aria-invalid:border-invalid"
                        />
                      </label>
                      <div className="-mt-1 flex justify-between gap-2 text-xs">
                        <span
                          className={keyLen > 0 && !key ? "text-destructive-fg" : "text-muted-foreground"}
                        >
                          {keyLen > 0 && !key
                            ? "Only 0–9 and a–f, 64 characters."
                            : "The repeater's full public key."}
                        </span>
                        <span className="font-mono text-muted-foreground">{keyLen} / 64</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        On the repeater, the CLI command{" "}
                        <span className="font-mono text-foreground">get public.key</span> prints it.
                      </p>
                      <label className="flex flex-col gap-1.5 text-[13px] font-medium">
                        Name (optional)
                        <Input
                          value={keyName}
                          onChange={(e) => setKeyName(e.target.value)}
                          maxLength={64}
                          placeholder="Replaced by the repeater's own name once its settings are read"
                          className="font-normal"
                        />
                      </label>
                    </div>
                  )}
                </fieldset>
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                <input type="hidden" name="radioId" value={radio!.id} />
                <input type="hidden" name="publicKey" value={key ?? ""} />
                {mode === "key" && keyName.trim() ? (
                  <input type="hidden" name="name" value={keyName.trim()} />
                ) : null}
                <div className="flex items-center gap-3 rounded-xl border border-border bg-surface p-3">
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-[13px] font-semibold">{pickName}</span>
                    <span className="text-xs text-muted-foreground">
                      <span className="font-mono text-primary-strong">{key?.slice(0, 8)}</span> · via{" "}
                      {radio!.name}
                    </span>
                  </span>
                  {added ? null : (
                    <Button type="button" variant="outline" size="sm" onClick={() => setStep(1)}>
                      Change
                    </Button>
                  )}
                </div>

                <label className="flex flex-col gap-1.5 text-[13px] font-semibold">
                  3 · Add to Property
                  <Select name="propertyId" defaultValue={properties[0]?.id ?? ""} className="font-normal">
                    <option value="">No property</option>
                    {properties.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </Select>
                  {properties.length === 0 ? (
                    <span className="text-xs font-normal text-muted-foreground">
                      Properties group repeaters for sharing. Create one under Settings → Properties.
                    </span>
                  ) : null}
                </label>

                <fieldset className="flex flex-col gap-2">
                  <legend className="mb-2 text-[13px] font-semibold">4 · Log in as</legend>
                  <label className={cn(choice(true), "items-start p-3")}>
                    <input
                      type="radio"
                      name="access"
                      defaultChecked
                      className="mt-px size-[18px] accent-primary"
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[13px] font-semibold">Admin login</span>
                      <span className="text-xs text-muted-foreground">
                        Settings, telemetry and the CLI. The repeater is told to trust {radio!.name}.
                      </span>
                    </span>
                  </label>
                  <label className={cn(choice(false), "cursor-not-allowed items-start p-3 opacity-60")}>
                    <input type="radio" name="access" disabled className="mt-px size-[18px]" />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-[13px] font-semibold">Guest login</span>
                      <span className="text-xs text-muted-foreground">
                        Telemetry only. Arrives with telemetry.
                      </span>
                    </span>
                  </label>
                </fieldset>

                <div className="flex flex-col gap-2.5">
                  <label className="flex flex-col gap-1.5 text-[13px] font-medium">
                    Admin password
                    <Input
                      type="password"
                      name="password"
                      required
                      maxLength={64}
                      autoComplete="off"
                      placeholder="The repeater's admin password"
                      aria-invalid={!!state?.fieldErrors?.password}
                      className="font-normal"
                    />
                  </label>
                  <div
                    role="note"
                    className="flex gap-2.5 rounded-xl border border-info-line bg-info-bg p-3 text-info-fg"
                  >
                    <Info className="mt-0.5 size-4 shrink-0" aria-hidden />
                    <p className="text-xs leading-normal">
                      Atalaya never stores repeater admin passwords. It is used once, through{" "}
                      <strong>{radio!.name}</strong>, to make the repeater trust that radio. After that, admin
                      access works only through that radio.
                    </p>
                  </div>
                </div>
                {state && !state.ok && state.message ? (
                  <Alert variant="destructive">
                    {state.message}
                    {added ? (
                      <>
                        {" "}
                        {pickName} is in your list, waiting for its password: try again here, or on{" "}
                        <Link
                          href={`/repeaters/${added}`}
                          onClick={() => setOpen(false)}
                          className="font-medium underline"
                        >
                          its page
                        </Link>
                        .
                      </>
                    ) : null}
                  </Alert>
                ) : null}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <p className="flex-[1_1_220px] text-xs text-muted-foreground">
                {step === 1
                  ? "The radio must be connected; its edge sends the login over LoRa."
                  : "The login can take a few minutes over LoRa: a repeater ignores a wrong password, so it is tried again first."}
              </p>
              <div className="flex gap-2">
                {step === 1 ? (
                  <>
                    <Dialog.Close asChild>
                      <Button type="button" variant="outline">
                        Cancel
                      </Button>
                    </Dialog.Close>
                    {/* Keys keep this and the submit button separate elements: reusing one would let the
                        click that shows step 2 also submit the form. */}
                    <Button key="continue" type="button" disabled={!key || !radio} onClick={() => setStep(2)}>
                      Continue
                    </Button>
                  </>
                ) : (
                  <>
                    {added ? null : (
                      <Button key="back" type="button" variant="outline" onClick={() => setStep(1)}>
                        Back
                      </Button>
                    )}
                    <Button key="submit" type="submit" disabled={pending}>
                      {pending ? "Sending…" : added ? "Log in" : "Log in and add"}
                    </Button>
                  </>
                )}
              </div>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
