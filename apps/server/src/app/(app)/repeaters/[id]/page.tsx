import { capabilitiesOf, roleLabel } from "@atalaya/auth-policy";
import type { ConfigFieldDescriptor, ConfigValue } from "@atalaya/driver-core";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { CommandStatusBadge, RepeaterStatusBadge } from "@/components/status-badges";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { timeAgo } from "@/lib/format";
import { cn } from "@/lib/utils";
import { SharingPanel } from "@/components/sharing/sharing-panel";
import { actionCtx } from "@/server/action-context";
import { requireProperty } from "@/server/dal";
import { definitions } from "@/server/drivers";
import { ownProperties } from "@/server/services/properties";
import { repeaterDetail, type SnapshotConfig } from "@/server/services/repeaters";
import { readConfigAction, rebootAction, removeRepeaterAction, sendAdvertAction } from "../actions";
import { RepeaterWorkspace } from "../workspace";
import { EnrolForm } from "./enrol-form";
import { PropertySelect } from "./property-select";

export const metadata: Metadata = { title: "Repeater" };

const TABS = [
  ["settings", "Device Settings"],
  ["telemetry", "Telemetry"],
  ["cli", "CLI"],
  ["sharing", "Sharing"],
] as const;
type Tab = (typeof TABS)[number][0];

const timeFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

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
  if (field.options) return field.options.find((o) => o.value === value)?.label ?? String(value);
  return field.unit ? `${value} ${field.unit}` : String(value);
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
  searchParams: Promise<{ tab?: string }>;
}) {
  const [{ id }, sp, ctx] = await Promise.all([params, searchParams, actionCtx()]);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const detail = await repeaterDetail(ctx.db, ctx.userId, id);
  if (!detail) notFound();
  const { repeater: rep, radio, edge, snapshot, history, role, property, owner } = detail;
  const caps = capabilitiesOf(role);
  const isOwner = role === "owner";
  const tabs = TABS.filter(
    ([t]) =>
      (t !== "settings" || caps.has("config:read")) &&
      (t !== "cli" || caps.has("cli:use")) &&
      (t !== "sharing" || caps.has("grants:manage")),
  );
  const tab: Tab = tabs.find(([t]) => t === sp.tab)?.[0] ?? tabs[0]![0];
  const canSeeProperty = property
    ? await requireProperty(ctx, property.id, "property:view").then(
        () => true,
        () => false,
      )
    : false;
  const historyLabel = caps.has("history:read")
    ? "Newest first · passwords are never stored"
    : "Your commands and settings reads, newest first";

  const driver = definitions.get(rep.technology);
  const config = snapshot?.config as SnapshotConfig | undefined;
  const firmware = rep.firmwareVersion ?? undefined;
  const fields = driver.configFields(firmware ? { firmware } : {}).filter((f) => !f.writeOnly);
  const groups = [...new Set(fields.map((f) => f.group))];
  const values = config?.values ?? {};
  const missing = Object.values(config?.fields ?? {}).filter(
    (s) => s.status !== "ok" && s.status !== "unsupported",
  );
  const trusted = ["reading", "ready", "partial", "read_failed"].includes(rep.status);
  const busy = rep.status === "pending" || rep.status === "reading";
  const field = (k: string) => fields.find((f) => f.key === k);

  const stats: [string, string][] = [
    ["Firmware", firmware ? `v${firmware}` : "—"],
    ["Frequency", field("radio.freq") ? show(field("radio.freq")!, values["radio.freq"]) : "—"],
    [
      "Bandwidth · SF · CR",
      values["radio.bw"] !== undefined
        ? `${values["radio.bw"]} kHz · SF${values["radio.sf"] ?? "?"} · 4/${values["radio.cr"] ?? "?"}`
        : "—",
    ],
    ["TX power", field("tx") ? show(field("tx")!, values.tx) : "—"],
    ["Repeating", field("repeat") ? show(field("repeat")!, values.repeat) : "—"],
    ["Location", values.lat !== undefined && values.lon !== undefined ? `${values.lat}, ${values.lon}` : "—"],
  ];

  return (
    <RepeaterWorkspace selectedId={rep.id}>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="grid min-w-0 gap-1">
          <div className="text-[13px] text-muted-foreground">
            Equipment
            {property ? (
              <>
                {" / "}
                {canSeeProperty ? (
                  <Link href={`/properties/${property.id}`} className="text-primary-strong hover:underline">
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
                <Link href={`/edges/${edge.id}`} className="text-primary-strong hover:underline">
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
            Heard {timeAgo(rep.lastSeenAt)} ·{" "}
            <span className="break-all font-mono text-xs text-primary-strong">{rep.publicKey}</span>
          </p>
        </div>
        {trusted && (caps.has("repeater:advert") || caps.has("config:read")) ? (
          <div className="flex flex-wrap gap-2">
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
            {caps.has("config:read") ? (
              <ActionButton
                action={readConfigAction}
                fields={{ repeaterId: rep.id }}
                disabled={busy}
                variant="default"
              >
                Re-read settings
              </ActionButton>
            ) : null}
          </div>
        ) : null}
      </header>

      {rep.status === "pending" ? (
        <Alert variant="info">
          Login sent via {radio.name}. Waiting for {rep.name} to reply over LoRa; this can take up to a
          minute.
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
          {rep.statusDetail ?? "The settings could not be read."} Use Re-read settings to try again.
        </Alert>
      ) : rep.statusDetail ? (
        <Alert>{rep.statusDetail}</Alert>
      ) : null}

      {caps.has("config:read") ? (
        <section aria-label="Current state">
          <Card>
            <CardHeader>
              <CardTitle className="text-[17px]">Current state</CardTitle>
              <CardDescription>
                {snapshot
                  ? `From the settings read ${timeAgo(snapshot.capturedAt)}`
                  : "Appears once the settings have been read."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <dl className="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3">
                {stats.map(([label, value]) => (
                  <div key={label} className="rounded-xl border border-border bg-surface px-3.5 py-3">
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="mt-1 font-display text-[17px] font-semibold">{value}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
          </Card>
        </section>
      ) : null}

      <div>
        <nav aria-label="Repeater sections" className="flex gap-1 border-b border-border">
          {tabs.map(([t, label]) => (
            <Link
              key={t}
              href={`/repeaters/${rep.id}?tab=${t}`}
              aria-current={tab === t ? "page" : undefined}
              scroll={false}
              className={cn(
                "-mb-px border-b-2 px-4 py-2.5 text-sm font-medium",
                tab === t
                  ? "border-primary text-primary-strong"
                  : "border-transparent text-foreground-2 hover:text-foreground",
              )}
            >
              {label}
            </Link>
          ))}
        </nav>

        <div className="pt-5">
          {tab === "settings" ? (
            !config ? (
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
                    <ActionButton
                      action={readConfigAction}
                      fields={{ repeaterId: rep.id, onlyMissing: "1" }}
                      disabled={busy}
                    >
                      Read the missing ones
                    </ActionButton>
                  </Alert>
                ) : null}
                <p className="text-[13px] text-muted-foreground">
                  Read-only for now. Changing settings, with review and verification, arrives in the next
                  release.
                </p>
                {groups.map((g) => (
                  <fieldset key={g} className="rounded-[20px] border border-border bg-card px-5 pb-3 pt-1">
                    <legend className="px-1 font-display text-base font-semibold">{g}</legend>
                    <dl className="divide-y divide-[#F0EEF7]">
                      {fields
                        .filter((f) => f.group === g)
                        .map((f) => {
                          const st = config.fields[f.key];
                          return (
                            <div
                              key={f.key}
                              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5"
                            >
                              <dt className="text-sm">
                                {f.label}
                                {f.help ? (
                                  <span className="block text-xs text-muted-foreground">{f.help}</span>
                                ) : null}
                              </dt>
                              <dd className="text-right text-sm font-medium">
                                {st?.status === "unsupported" ? (
                                  <span className="text-muted-foreground">Not on this firmware</span>
                                ) : st && st.status !== "ok" ? (
                                  <span className="text-warning-fg" title={st.detail}>
                                    {st.status === "timeout"
                                      ? "No reply"
                                      : st.status === "not_read"
                                        ? "Not read"
                                        : "Error"}
                                  </span>
                                ) : (
                                  show(f, values[f.key])
                                )}
                              </dd>
                            </div>
                          );
                        })}
                    </dl>
                  </fieldset>
                ))}
              </div>
            )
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
            <p className="text-[13px] text-muted-foreground">
              Battery, noise floor, airtime and packet counts, collected on a schedule, arrive in a later
              release.
            </p>
          ) : (
            <p className="text-[13px] text-muted-foreground">
              A remote CLI for this repeater, with dangerous commands confirmed, arrives in a later release.
            </p>
          )}
        </div>
      </div>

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
                      <TD className="max-w-80 truncate text-foreground-2" title={commandSummary(c)}>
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
    </RepeaterWorkspace>
  );
}
