import { OBSERVER_PROTOCOL_VERSION, type RadioInfo } from "@atalaya/protocol";
import { capabilitiesOf, roleLabel } from "@atalaya/auth-policy";
import {
  describeRegionChanges,
  describeRegions,
  type ConfigFieldDescriptor,
  type ConfigValue,
} from "@atalaya/driver-core";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { CooldownButton } from "@/components/cooldown-button";
import { MuteButton } from "@/components/mute-button";
import { isMuted } from "@/server/notifications/noise";
import { TimeAgo } from "@/components/time-ago";
import { viewerDigits } from "@/server/locale";
import { cooldownLeft } from "@/server/services/cooldown";
import { latestTelemetry, telemetryInFlight } from "@/server/services/telemetry";
import { CurrentState } from "./current-state";
import { CommandStatusBadge, RepeaterStatusBadge } from "@/components/status-badges";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { atStep } from "@/lib/format";
import { cn } from "@/lib/utils";
import { SharingPanel } from "@/components/sharing/sharing-panel";
import { actionCtx } from "@/server/action-context";
import { requireProperty } from "@/server/dal";
import { definitions } from "@/server/drivers";
import {
  changeHistory,
  compareSnapshots,
  snapshotHistory,
  type ChangeRecord,
} from "@/server/services/config";
import { ownProperties } from "@/server/services/properties";
import { planContext } from "@/server/services/repeater-core";
import { cliLog } from "@/server/services/cli";
import {
  locationOf,
  neighbourLocations,
  repeaterDetail,
  type SnapshotConfig,
} from "@/server/services/repeaters";
import { unitsOf } from "@/server/unit-system";
import {
  readConfigAction,
  rebootAction,
  removeRepeaterAction,
  requestTelemetryAction,
  sendAdvertAction,
} from "../actions";
import { RepeaterWorkspace } from "../workspace";
import { ActivityPanel } from "./activity-panel";
import { BatterySelect } from "./battery-select";
import { CliConsole } from "./cli-console";
import { EnrolForm } from "./enrol-form";
import { PropertySelect } from "./property-select";
import { SettingsForm, type FieldView } from "./settings-form";
import { LocationMap, NoLocation } from "./location-map";
import { PathsPanel } from "./paths-panel";
import { isRange, TelemetryPanel } from "./telemetry-panel";
import { viewerTimeFormat } from "@/server/time-zone";

export const metadata: Metadata = { title: "Repeater" };

const TABS = [
  ["telemetry", "Telemetry"],
  ["settings", "Device Settings"],
  ["paths", "Paths"],
  ["cli", "CLI"],
  ["activity", "Activity"],
  ["sharing", "Sharing"],
] as const;
type Tab = (typeof TABS)[number][0];

const TIME: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
};

const kindLabel: Record<string, string> = {
  enrol: "Log in and trust radio",
  "config.read": "Read settings",
  "config.apply": "Apply settings",
  cli: "CLI",
  reboot: "Reboot",
  telemetry: "Telemetry",
  discover: "Discover",
};

function commandLabel(c: { kind: string; operations: unknown }) {
  if (c.kind === "cli") {
    const ops = (c.operations ?? []) as { kind: string; command?: string }[];
    const line = ops.find((o) => o.kind === "cli")?.command;
    if (line) return `CLI · ${line}`;
  }
  return kindLabel[c.kind] ?? c.kind;
}

function show(field: ConfigFieldDescriptor, value: ConfigValue | undefined): string {
  if (value === undefined) return "—";
  if (field.type === "boolean") return value ? "On" : "Off";
  if (field.type === "regions") return describeRegions(String(value));
  if (field.allowEmpty && value === "") return "None";
  // Options are text; values read from a node can be numbers.
  if (field.options) return field.options.find((o) => o.value === String(value))?.label ?? String(value);
  const text = typeof value === "number" ? atStep(value, field.step) : String(value);
  return field.unit ? `${text} ${field.unit}` : text;
}

function commandSummary(c: { kind: string; operations: unknown; error: string | null; result: unknown }) {
  if (c.error) return c.error;
  const results = (c.result as { results?: { ok: boolean; data?: unknown; error?: string }[] } | null)
    ?.results;
  if (!results) return "";
  const failed = results.filter((r) => !r.ok);
  if (c.kind === "config.read") {
    const total = results.length - 2;
    return failed.length ? `${total - failed.length} of ${total} read` : `${total} values read`;
  }
  if (c.kind === "config.apply") {
    // The commands that change something (a `set`, or a `region` change); the rest log in and read back.
    const ops = (c.operations ?? []) as { kind: string; expect?: string }[];
    const writes = ops.filter((o) => o.kind === "cli" && o.expect === "ok").length;
    const sent = `${writes} command${writes === 1 ? "" : "s"}`;
    const refused = failed.length;
    return refused
      ? `${sent} · ${refused} step${refused === 1 ? "" : "s"} failed`
      : `${sent} sent, read back`;
  }
  if (failed.length) return failed[0]!.error ?? "failed";
  const last = results.at(-1)?.data;
  if (c.kind === "enrol") {
    const fw = (last as { firmware?: string } | undefined)?.firmware;
    return `Radio trusted as admin${fw ? ` · v${fw}` : ""}`;
  }
  return typeof last === "string" ? last : "";
}

export default async function RepeaterPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{
    tab?: string;
    from?: string;
    to?: string;
    range?: string;
    kind?: string;
    before?: string;
  }>;
}) {
  const [{ id }, sp, ctx, timeFmt] = await Promise.all([
    params,
    searchParams,
    actionCtx(),
    viewerTimeFormat(TIME),
  ]);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const detail = await repeaterDetail(ctx.db, ctx.userId, id);
  if (!detail) notFound();
  const { repeater: rep, radio, edge, snapshot, history, role, property, owner } = detail;
  const caps = capabilitiesOf(role);
  const isOwner = role === "owner";
  const tabs = TABS.filter(
    ([t]) =>
      (t !== "settings" || caps.has("config:read")) &&
      (t !== "paths" || caps.has("config:read")) &&
      (t !== "cli" || caps.has("cli:use")) &&
      (t !== "activity" || caps.has("history:read:limited")) &&
      (t !== "sharing" || caps.has("grants:manage")),
  );
  const tab: Tab = tabs.find(([t]) => t === sp.tab)?.[0] ?? tabs[0]![0];
  const config = snapshot?.config as SnapshotConfig | undefined;
  const values = config?.values ?? {};
  const location = locationOf(values);
  const settingsTab = tab === "settings" && !!config;
  const [
    muted,
    canSeeProperty,
    neighbours,
    changes,
    snapshots,
    readCooldownMs,
    telemetryCooldownMs,
    units,
    telemetry,
    collecting,
  ] = await Promise.all([
    isMuted(ctx.db, ctx.userId, { type: "repeater", id: rep.id }),
    property
      ? requireProperty(ctx, property.id, "property:view").then(
          () => true,
          () => false,
        )
      : false,
    location && tab === "telemetry" && caps.has("config:read")
      ? neighbourLocations(ctx.db, ctx.userId, rep)
      : [],
    settingsTab ? changeHistory(ctx.db, rep.id) : [],
    settingsTab ? snapshotHistory(ctx.db, rep.id) : [],
    cooldownLeft(ctx.redis, "config.read", rep.id),
    cooldownLeft(ctx.redis, "telemetry", rep.id),
    unitsOf(ctx.db, ctx.userId),
    latestTelemetry(ctx.db, [rep.id]).then((m) => m.get(rep.id)),
    telemetryInFlight(ctx.db, rep.id),
  ]);
  const historyLabel = caps.has("history:read")
    ? "Newest first · passwords are never stored"
    : "Your commands and settings reads, newest first";

  const driver = definitions.get(rep.technology);
  const plan = planContext(rep);
  const fields = driver.configFields(plan).filter((f) => !f.writeOnly);
  const missing = Object.values(config?.fields ?? {}).filter(
    (s) => s.status !== "ok" && s.status !== "unsupported",
  );
  const trusted = ["reading", "ready", "partial", "read_failed"].includes(rep.status);
  const radioHashSize = (radio.selfInfo as RadioInfo | null)?.pathHashSize;
  const busy = rep.status === "pending" || rep.status === "reading";
  const field = (k: string) => fields.find((f) => f.key === k);

  const latest = changes.find((c) => c.status !== "conflict");
  const applying = latest?.status === "applying";
  const recent = latest && (applying || finishedWithin(latest.completedAt, 15 * 60_000)) ? latest : undefined;
  const canWrite = caps.has("config:write");
  const formFields: FieldView[] = driver
    .configFields(plan)
    .filter((f) => canWrite || !f.writeOnly)
    .map((f) => {
      const st = config?.fields[f.key]?.status;
      return {
        ...f,
        readState: f.writeOnly || st === "ok" ? "ok" : st === "unsupported" ? "unsupported" : "missing",
        ...(st === "timeout" ? { readLabel: "No reply" } : st === "error" ? { readLabel: "Error" } : {}),
        ...(config?.fields[f.key]?.detail ? { readDetail: config.fields[f.key]!.detail! } : {}),
        ...(f.danger === "dangerous" && !caps.has("config:write:dangerous")
          ? { locked: "Only an Admin or the owner can change it." }
          : {}),
      };
    });
  const paused = applying
    ? "A change is being applied. Wait for it to finish."
    : rep.status === "reading"
      ? "A read is running. Wait for it to finish."
      : rep.status !== "ready" && rep.status !== "partial"
        ? "Settings can be changed once the repeater is ready."
        : undefined;
  // Compare two snapshots: the chosen ones, or the two newest.
  const compareTo = snapshots.find((x) => x.id === sp.to) ?? snapshots[0];
  const compareFrom = snapshots.find((x) => x.id === sp.from) ?? snapshots[1];
  const compared =
    compareFrom && compareTo && compareFrom.id !== compareTo.id
      ? await compareSnapshots(ctx, rep.id, compareFrom.id, compareTo.id)
      : undefined;
  const differences = compared
    ? fields.filter((f) => {
        const a = compared.from.config.values[f.key];
        const b = compared.to.config.values[f.key];
        return a === undefined || b === undefined ? a !== b : String(a) !== String(b);
      })
    : [];

  return (
    <RepeaterWorkspace selectedId={rep.id} sections={{ items: tabs, current: tab }}>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="grid min-w-0 gap-1">
          <div className="text-[13px] text-muted-foreground">
            Equipment
            {property ? (
              <>
                {" / "}
                {canSeeProperty ? (
                  <Link
                    href={`/properties/${property.id}`}
                    className="text-primary-strong underline hover:no-underline"
                  >
                    {property.name}
                  </Link>
                ) : (
                  property.name
                )}
              </>
            ) : null}
            {" / "}
            {isOwner ? (
              <>
                via{" "}
                <Link href={`/edges/${edge.id}`} className="text-primary-strong underline hover:no-underline">
                  {radio.name} · {edge.name}
                </Link>
              </>
            ) : (
              <>
                {roleLabel[role]} · shared by {owner.name}
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="font-display text-[34px] font-semibold leading-[1.1] tracking-[-0.02em]">
              {rep.name}
            </h1>
            <RepeaterStatusBadge status={rep.status} />
          </div>
          <p className="text-[13px] text-muted-foreground">
            Heard <TimeAgo date={rep.lastSeenAt} /> ·{" "}
            <span className="break-all font-mono text-xs text-primary-strong">{rep.publicKey}</span>
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <MuteButton type="repeater" id={rep.id} muted={muted} />
          {trusted && (caps.has("repeater:advert") || caps.has("repeater:reboot")) ? (
            <>
              {caps.has("repeater:advert") ? (
                <ActionButton action={sendAdvertAction} fields={{ repeaterId: rep.id }} disabled={busy}>
                  Send advert
                </ActionButton>
              ) : null}
              {caps.has("repeater:reboot") ? (
                <ActionButton
                  action={rebootAction}
                  fields={{ repeaterId: rep.id }}
                  disabled={busy}
                  confirm={`Reboot ${rep.name}? It stops repeating for about a minute.`}
                >
                  Reboot
                </ActionButton>
              ) : null}
            </>
          ) : null}
        </div>
      </header>

      {rep.status === "pending" ? (
        <Alert variant="info">
          Login sent via {radio.name}. Waiting for {rep.name} to reply over LoRa; this can take a minute or
          two.
        </Alert>
      ) : rep.status === "reading" ? (
        <Alert variant="info">
          Reading settings one by one through {radio.name}. Each takes a few seconds over LoRa.
        </Alert>
      ) : (rep.status === "untrusted" || rep.status === "unsupported") && !caps.has("repeater:enrol") ? (
        <Alert variant="destructive">
          {rep.statusDetail ?? `${rep.name} does not trust ${radio.name}.`} Only {owner.name}, the owner, can
          log in to it again.
        </Alert>
      ) : rep.status === "untrusted" ? (
        <Card>
          <CardHeader>
            <CardTitle>Log in again</CardTitle>
            <CardDescription>
              {rep.statusDetail ?? `${rep.name} does not trust ${radio.name}.`} Enter the repeater&apos;s
              admin password so it trusts this radio again.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <EnrolForm repeaterId={rep.id} radioName={radio.name} />
          </CardContent>
        </Card>
      ) : rep.status === "unsupported" ? (
        <Card>
          <CardHeader>
            <CardTitle>Upgrade the firmware</CardTitle>
            <CardDescription>
              {rep.statusDetail ?? "This repeater's firmware is not supported."} After upgrading, log in
              again.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <EnrolForm repeaterId={rep.id} radioName={radio.name} />
          </CardContent>
        </Card>
      ) : rep.status === "read_failed" ? (
        <Alert variant="destructive">
          {rep.statusDetail ?? "The settings could not be read."} Use Re-read settings in Device Settings to
          try again.
        </Alert>
      ) : rep.statusDetail ? (
        <Alert>{rep.statusDetail}</Alert>
      ) : null}

      <div className="flex flex-col gap-5">
        <h2 className="border-b border-border pb-3 font-display text-[22px] font-semibold tracking-[-0.01em]">
          {tabs.find(([t]) => t === tab)![1]}
        </h2>
        <div>
          {tab === "settings" ? (
            <div className="grid gap-4">
              {trusted ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-[13px] text-muted-foreground">
                    {snapshot ? (
                      <>
                        Read from the repeater <TimeAgo date={snapshot.capturedAt} />.
                      </>
                    ) : (
                      "Not read yet."
                    )}{" "}
                    A setting that gets no reply is asked again, up to 3 times.
                  </p>
                  <CooldownButton
                    action={readConfigAction}
                    fields={{ repeaterId: rep.id }}
                    disabled={busy}
                    cooldownMs={readCooldownMs}
                    variant="default"
                  >
                    Re-read settings
                  </CooldownButton>
                </div>
              ) : null}
              {!config ? (
                <p className="text-[13px] text-muted-foreground">
                  {trusted || busy
                    ? "The settings appear here once they have been read."
                    : rep.status === "unsupported"
                      ? "The settings can be read once the firmware is supported."
                      : "Log in to the repeater to read its settings."}
                </p>
              ) : (
                <div className="grid gap-4">
                  {missing.length ? (
                    <Alert className="flex flex-wrap items-center justify-between gap-3">
                      <span>
                        {missing.length} setting{missing.length === 1 ? " was" : "s were"} not read; the
                        repeater did not answer in time.
                      </span>
                      <CooldownButton
                        action={readConfigAction}
                        fields={{ repeaterId: rep.id, onlyMissing: "1" }}
                        disabled={busy}
                        cooldownMs={readCooldownMs}
                      >
                        Read the missing ones
                      </CooldownButton>
                    </Alert>
                  ) : null}
                  {recent ? (
                    <ChangeSetPanel
                      set={recent}
                      canReboot={caps.has("repeater:reboot")}
                      repeaterId={rep.id}
                      repeaterName={rep.name}
                      fields={fields}
                    />
                  ) : null}
                  <SettingsForm
                    repeaterId={rep.id}
                    repeaterName={rep.name}
                    radioName={radio.name}
                    snapshotId={snapshot!.id}
                    values={values}
                    fields={formFields}
                    canWrite={canWrite}
                    {...(paused ? { paused } : {})}
                  />
                  <Card>
                    <CardHeader>
                      <CardTitle className="text-[17px]">Settings history</CardTitle>
                      <CardDescription>Who changed what, and how each change was read back.</CardDescription>
                    </CardHeader>
                    <CardContent className="grid gap-5">
                      {changes.length === 0 ? (
                        <p className="text-[13px] text-muted-foreground">No changes yet.</p>
                      ) : (
                        <ul className="divide-y divide-border-soft rounded-xl border border-border">
                          {changes.map((c) => (
                            <li key={c.id} className="grid gap-1 px-4 py-3">
                              <div className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="font-semibold">{c.requesterName ?? "Someone"}</span>
                                <span className="text-muted-foreground">{timeFmt.format(c.createdAt)}</span>
                                <ChangeSetBadge status={c.status} />
                              </div>
                              <ul className="grid gap-0.5 text-[13px] text-foreground-2">
                                {c.changes.map((ch) => (
                                  <li key={ch.key}>
                                    {ch.label}: {valueText(ch.from, ch.unit, field(ch.key))} →{" "}
                                    {valueText(ch.to, ch.unit, field(ch.key))}
                                    {ch.outcome && ch.outcome !== "applied" ? (
                                      <span className="text-warning-fg">
                                        {" "}
                                        · {outcomeLabel[ch.outcome]}
                                        {ch.detail ? ` (${ch.detail})` : ""}
                                      </span>
                                    ) : null}
                                  </li>
                                ))}
                              </ul>
                            </li>
                          ))}
                        </ul>
                      )}
                      {snapshots.length > 1 ? (
                        <form method="get" className="grid gap-3">
                          <input type="hidden" name="tab" value="settings" />
                          <p className="text-sm font-medium">Compare snapshots</p>
                          <div className="flex flex-wrap items-end gap-2">
                            {(["from", "to"] as const).map((side) => (
                              <label key={side} className="grid gap-1 text-[13px]">
                                {side === "from" ? "From" : "To"}
                                <Select
                                  name={side}
                                  defaultValue={(side === "from" ? compareFrom : compareTo)?.id}
                                  className="w-auto min-w-64"
                                >
                                  {snapshots.map((x) => (
                                    <option key={x.id} value={x.id}>
                                      {timeFmt.format(x.capturedAt)} · {sourceLabel(x)}
                                    </option>
                                  ))}
                                </Select>
                              </label>
                            ))}
                            <Button type="submit" variant="outline">
                              Compare
                            </Button>
                          </div>
                          {compared ? (
                            differences.length === 0 ? (
                              <p className="text-[13px] text-muted-foreground">No differences.</p>
                            ) : (
                              <Table>
                                <THead>
                                  <TR>
                                    <TH>Setting</TH>
                                    <TH>From</TH>
                                    <TH>To</TH>
                                  </TR>
                                </THead>
                                <TBody>
                                  {differences.map((f) => (
                                    <TR key={f.key}>
                                      <TD>{f.label}</TD>
                                      <TD className="text-foreground-2">
                                        {show(f, compared.from.config.values[f.key])}
                                      </TD>
                                      <TD className="font-medium">
                                        {show(f, compared.to.config.values[f.key])}
                                        {f.type === "regions" ? (
                                          <ul className="mt-1 list-disc pl-5 text-xs font-normal text-foreground-2">
                                            {describeRegionChanges(
                                              String(compared.from.config.values[f.key] ?? ""),
                                              String(compared.to.config.values[f.key] ?? ""),
                                            ).map((c) => (
                                              <li key={c}>{c}</li>
                                            ))}
                                          </ul>
                                        ) : null}
                                      </TD>
                                    </TR>
                                  ))}
                                </TBody>
                              </Table>
                            )
                          ) : null}
                        </form>
                      ) : null}
                    </CardContent>
                  </Card>
                </div>
              )}
              {caps.has("config:write") ? (
                <div className="flex flex-wrap items-end justify-between gap-3 rounded-[20px] border border-border px-5 py-4">
                  <p className="max-w-md text-[13px] text-muted-foreground">
                    What {rep.name} runs on. Atalaya estimates the charge and the low-battery alert from it;
                    nothing is sent to the repeater.
                  </p>
                  <BatterySelect repeaterId={rep.id} current={rep.battery} />
                </div>
              ) : null}
              {caps.has("repeater:delete") ? (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-border px-5 py-4">
                  <p className="text-[13px] text-muted-foreground">
                    Removing stops managing {rep.name} here. The repeater keeps its settings and still trusts{" "}
                    {radio.name}.
                  </p>
                  <ActionButton
                    action={removeRepeaterAction}
                    fields={{ repeaterId: rep.id }}
                    variant="destructive-outline"
                    confirm={`Stop managing ${rep.name}? Its saved settings here are deleted.`}
                  >
                    Remove repeater
                  </ActionButton>
                </div>
              ) : null}
            </div>
          ) : tab === "sharing" ? (
            <div className="grid gap-4">
              {isOwner ? (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-[17px]">Property</CardTitle>
                    <CardDescription>
                      Everyone the property is shared with can reach this repeater too, with their property
                      role.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <PropertySelect
                      repeaterId={rep.id}
                      current={rep.propertyId}
                      properties={await ownProperties(ctx)}
                    />
                  </CardContent>
                </Card>
              ) : null}
              <SharingPanel
                ctx={ctx}
                resource={{ type: "repeater", id: rep.id }}
                description={
                  property
                    ? `People listed here reach only ${rep.name}. People with access to ${property.name} reach it too.`
                    : `People listed here reach only ${rep.name}.`
                }
              />
            </div>
          ) : tab === "telemetry" ? (
            <div className="grid gap-5">
              <div className="flex flex-wrap items-start gap-4">
                <CurrentState
                  repeater={rep}
                  radioName={radio.name}
                  sample={telemetry?.lastOk ?? null}
                  units={units}
                  digits={await viewerDigits()}
                />
                {caps.has("config:read") ? (
                  <div className="flex-[2_1_260px] max-w-[380px] max-sm:max-w-none">
                    {location ? (
                      <LocationMap here={{ name: rep.name, ...location }} others={neighbours} />
                    ) : (
                      <NoLocation read={!!snapshot} />
                    )}
                  </div>
                ) : null}
              </div>
              <TelemetryPanel
                db={ctx.db}
                repeaterId={rep.id}
                range={isRange(sp.range) ? sp.range : "24h"}
                enabled={rep.telemetryEnabled}
                intervalMin={rep.telemetryIntervalMin}
                battery={rep.battery}
                units={units}
                request={
                  <>
                    {collecting ? (
                      <span className="inline-flex items-center gap-2 text-[13px] text-muted-foreground">
                        <Badge variant="primary" pulse>
                          Waiting
                        </Badge>
                        {collecting.origin === "scheduler"
                          ? "Scheduled reading"
                          : collecting.requestedBy === ctx.userId
                            ? "Your request"
                            : `${collecting.requesterName ?? "Someone"}'s request`}{" "}
                        sent <TimeAgo date={collecting.queuedAt} />, waiting for {rep.name} to reply.
                      </span>
                    ) : null}
                    {trusted && caps.has("telemetry:request") ? (
                      <CooldownButton
                        action={requestTelemetryAction}
                        fields={{ repeaterId: rep.id }}
                        cooldownMs={telemetryCooldownMs}
                        disabled={!!collecting}
                      >
                        Request telemetry
                      </CooldownButton>
                    ) : null}
                  </>
                }
              />
            </div>
          ) : tab === "paths" ? (
            <PathsPanel
              db={ctx.db}
              repeater={rep}
              radioName={radio.name}
              {...(radioHashSize ? { radioHashSize } : {})}
              canManage={caps.has("config:write")}
              canTest={trusted}
              // Setting paths came without a protocol version of its own, just before observers. An
              // edge that has reported a path can set one.
              edgeTooOld={
                !rep.route &&
                edge.protocolVersion !== null &&
                edge.protocolVersion < OBSERVER_PROTOCOL_VERSION
              }
            />
          ) : tab === "cli" ? (
            <CliConsole
              repeaterId={rep.id}
              repeaterName={rep.name}
              keyPrefix={rep.publicKey.slice(0, 8).toUpperCase()}
              radioName={radio.name}
              log={(await cliLog(ctx, rep.id)).map(({ at, ...l }) => ({ ...l, time: timeFmt.format(at) }))}
              {...(trusted ? {} : { disabled: "Enroll the radio first" })}
            />
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)] gap-5">
              <ActivityPanel db={ctx.db} repeaterId={rep.id} role={role} userId={ctx.userId} sp={sp} />
              {caps.has("history:read:limited") ? (
                <Card>
                  <CardHeader>
                    <CardTitle className="text-[17px]">Command history</CardTitle>
                    <CardDescription>{historyLabel}</CardDescription>
                  </CardHeader>
                  <CardContent className="px-2">
                    {history.length === 0 ? (
                      <p className="px-3 pb-2 text-[13px] text-muted-foreground">No commands yet.</p>
                    ) : (
                      <Table className="min-w-[640px]">
                        <THead>
                          <TR>
                            <TH>Time</TH>
                            <TH>Command</TH>
                            <TH>Status</TH>
                            <TH>Reply</TH>
                          </TR>
                        </THead>
                        <TBody>
                          {history.map((c) => (
                            <TR key={c.id}>
                              <TD className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                                {timeFmt.format(c.queuedAt)}
                              </TD>
                              <TD className="whitespace-nowrap">
                                {commandLabel(c)}
                                {c.origin === "system" ? (
                                  <span className="text-muted-foreground"> · automatic</span>
                                ) : null}
                              </TD>
                              <TD>
                                <CommandStatusBadge status={c.status} />
                              </TD>
                              <TD className="max-w-80 text-foreground-2 [overflow-wrap:anywhere]">
                                {commandSummary(c) || "—"}
                              </TD>
                            </TR>
                          ))}
                        </TBody>
                      </Table>
                    )}
                  </CardContent>
                </Card>
              ) : null}
            </div>
          )}
        </div>
      </div>
    </RepeaterWorkspace>
  );
}

/** Whether a change finished within the last `ms`. */
function finishedWithin(at: Date | null, ms: number): boolean {
  return !!at && Date.now() - at.getTime() < ms;
}

const outcomeLabel: Record<NonNullable<ChangeRecord["outcome"]>, string> = {
  applied: "Applied",
  mismatch: "Read back differently",
  unverified: "Not read back",
  failed: "Failed",
};

function valueText(v: ConfigValue | null, unit?: string, field?: ConfigFieldDescriptor): string {
  if (v === "" && field?.allowEmpty) return "None";
  if (v === null || v === undefined || v === "") return "—";
  const option = field?.options?.find((o) => o.value === String(v));
  if (option) return option.label;
  if (field?.type === "regions") return describeRegions(String(v));
  if (typeof v === "boolean") return v ? "On" : "Off";
  return unit ? `${v} ${unit}` : String(v);
}

function sourceLabel(x: { source: string; origin: string | null; requesterName: string | null }) {
  const what =
    { read: "Read", apply: "After a change", verify: "Verified", drift: "Drift check" }[x.source] ?? x.source;
  return x.origin === "user" && x.requesterName ? `${what} by ${x.requesterName}` : what;
}

function ChangeSetBadge({ status }: { status: string }) {
  if (status === "applied") return <Badge variant="success">Applied</Badge>;
  if (status === "applying" || status === "pending")
    return (
      <Badge variant="primary" pulse>
        Applying
      </Badge>
    );
  if (status === "partial") return <Badge variant="warning">Partly applied</Badge>;
  if (status === "conflict") return <Badge>Not sent · conflict</Badge>;
  return <Badge variant="destructive">Failed</Badge>;
}

/** The newest change: progress while it runs, then the outcome of each field. */
function ChangeSetPanel({
  set,
  canReboot,
  repeaterId,
  repeaterName,
  fields,
}: {
  set: { status: string; changes: ChangeRecord[]; requesterName: string | null };
  canReboot: boolean;
  repeaterId: string;
  repeaterName: string;
  fields: ConfigFieldDescriptor[];
}) {
  const field = (k: string) => fields.find((f) => f.key === k);
  const running = set.status === "applying";
  const reboot = !running && set.changes.some((c) => c.needsReboot && c.outcome === "applied");
  return (
    <div
      className={cn(
        "grid gap-2 rounded-[20px] border px-5 py-4",
        running ? "border-info-line bg-info-bg" : "border-border bg-surface",
      )}
      role="status"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-display text-base font-semibold">
          {running
            ? `Applying ${set.changes.length} change${set.changes.length === 1 ? "" : "s"}`
            : "Last change"}
        </span>
        <ChangeSetBadge status={set.status} />
        {set.requesterName ? (
          <span className="text-[13px] text-muted-foreground">by {set.requesterName}</span>
        ) : null}
      </div>
      <ul className="grid gap-1 text-sm">
        {set.changes.map((c) => (
          <li key={c.key} className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium">{c.label}</span>
            <span className="text-muted-foreground">
              {valueText(c.from, c.unit, field(c.key))} → {valueText(c.to, c.unit, field(c.key))}
            </span>
            {c.outcome ? (
              <Badge
                dot={false}
                variant={
                  c.outcome === "applied" ? "success" : c.outcome === "failed" ? "destructive" : "warning"
                }
                title={c.detail}
              >
                {outcomeLabel[c.outcome]}
              </Badge>
            ) : (
              <span className="text-xs text-muted-foreground">waiting…</span>
            )}
            {c.detail && c.outcome !== "applied" ? (
              <span className="text-xs text-muted-foreground">{c.detail}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {reboot ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-2">
          <p className="text-[13px] text-foreground-2">
            Radio changes take effect after {repeaterName} reboots.
          </p>
          {canReboot ? (
            <ActionButton
              action={rebootAction}
              fields={{ repeaterId }}
              confirm={`Reboot ${repeaterName} now? It comes back on the new radio settings, and only nodes using the same settings can reach it.`}
            >
              Reboot now
            </ActionButton>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
