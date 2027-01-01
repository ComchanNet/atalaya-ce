import {
  commands,
  discoveredNodes,
  edges,
  mqttBrokers,
  radioObserverBrokers,
  radios,
  repeaters,
} from "@atalaya/db";
import {
  DEVICE_FEATURES,
  type EdgeDevice,
  OBSERVER_PROTOCOL_VERSION,
  type RadioContacts,
  type RadioInfo,
  type SerialPortInfo,
  type TransportConfig,
} from "@atalaya/protocol";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { PageHeader } from "@/components/page-header";
import { CommandStatusBadge, EdgeStatusBadge, LinkBadge, RadioStatusBadge } from "@/components/status-badges";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { env } from "@/env";
import { NodesHeard } from "./nodes-heard";
import { TimeAgo } from "@/components/time-ago";
import { edgeVersion } from "@/lib/edge-version";
import { shortKey } from "@/lib/format";
import { transportLabel } from "@/lib/transport-label";
import type { Digits } from "@/lib/locale";
import { viewerDigits } from "@/server/locale";
import { describeContacts } from "@/lib/radio-contacts";
import { MuteButton } from "@/components/mute-button";
import { requireUser } from "@/server/auth/session";
import { isMuted } from "@/server/notifications/noise";
import { db } from "@/server/db";
import { takesCommands } from "@/server/services/radio-device";
import { edgesOnline } from "@/server/gateway/bus";
import { redis } from "@/server/redis";
import { deviceBrokerProblems, isService, servicesFor } from "@/server/services/brokers";
import { deviceRadio } from "@/server/services/device-radio";
import { canInstall, lastInstall } from "@/server/services/firmware";
import {
  checkNodeStatusAction,
  confirmRadioAction,
  disableRadioAction,
  discoverNodesAction,
  enableRadioAction,
  removeRadioAction,
  testRadioAction,
} from "../actions";
import { AddRadioForm } from "./add-radio-form";
import { ConnectionForm } from "./connection-form";
import { DeviceRadioCard } from "./device-radio-card";
import { DeviceSection } from "./device-section";
import { FirmwareSection } from "./firmware-section";
import { KeyActions } from "./key-actions";
import { ObserverForm } from "./observer-form";
import { PathHashForm } from "./path-hash-form";
import { VersionNotice } from "./version-notice";
import { viewerTimeFormat } from "@/server/time-zone";

export const metadata: Metadata = { title: "Edge" };

function RadioIcon() {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-8"
    >
      <rect x="9" y="8" width="14" height="19" rx="2" />
      <rect x="13" y="5" width="6" height="3" rx="1" />
      <rect x="12.5" y="14" width="7" height="7" rx="1" />
      <path d="M9 12H7M9 16H7M9 20H7M9 24H7M23 12h2M23 16h2M23 20h2M23 24h2" />
    </svg>
  );
}

/** The design's stat grid: hairline-separated cells with a label, a value and a note. */
function StatGrid({ stats }: { stats: { label: string; value: string; sub: string }[] }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-px overflow-hidden rounded-[14px] border border-border bg-border">
      {stats.map((st) => (
        <div key={st.label} className="bg-card px-3.5 py-3">
          <div className="text-xs text-muted-foreground">{st.label}</div>
          <div className="font-display text-xl font-semibold tracking-[-0.01em]">{st.value}</div>
          <div className="text-xs text-muted-foreground">{st.sub}</div>
        </div>
      ))}
    </div>
  );
}

function radioStats(info: RadioInfo, digits: Digits) {
  return [
    ...(info.radio
      ? [
          { label: "Frequency", value: `${info.radio.freqMHz} MHz`, sub: `BW ${info.radio.bwKHz} kHz` },
          {
            label: "Modulation",
            value: `SF${info.radio.sf} · CR${info.radio.cr}`,
            sub: "spreading · coding",
          },
          ...(info.radio.txPowerDbm !== undefined
            ? [{ label: "TX power", value: `${info.radio.txPowerDbm} dBm`, sub: "transmit" }]
            : []),
        ]
      : []),
    ...(info.batteryMv
      ? [{ label: "Battery", value: `${digits(info.batteryMv / 1000, 2)} V`, sub: "companion" }]
      : []),
  ];
}

/** Installing firmware goes as a restart, which it is as far as the queue is concerned. */
const commandName = (c: { kind: string; operations: unknown }) =>
  (c.operations as { kind: string }[]).some((o) => o.kind === "flash" || o.kind === "update")
    ? "firmware"
    : c.kind;

function took(ms: number, digits: Digits): string {
  return ms < 1000 ? `${ms} ms` : `${digits(ms / 1000, 1)} s`;
}

const TIME: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit" };

function summarize(cmd: { status: string; error: string | null; result: unknown }, digits: Digits): string {
  if (cmd.error) return cmd.error;
  const results = (cmd.result as { results?: { ok: boolean; data?: unknown; error?: string }[] } | null)
    ?.results;
  if (!results) return "";
  // A step may fail without failing the command, such as a setting this firmware does not have.
  const failed = cmd.status === "succeeded" ? undefined : results.find((r) => !r.ok);
  if (failed) return failed.error ?? "failed";
  const last = results.at(-1)?.data;
  if (Array.isArray(last)) return `${last.length} item(s)`;
  if (last && typeof last === "object") {
    const o = last as Record<string, unknown>;
    if ("batteryMv" in o)
      return `battery ${digits(Number(o.batteryMv) / 1000, 2)} V, noise ${o.noiseFloor} dBm, uptime ${Math.round(Number(o.uptimeS) / 3600)} h`;
  }
  return `${results.filter((r) => r.ok).length} operation(s) ok`;
}

export default async function EdgePage({ params }: { params: Promise<{ id: string }> }) {
  const [timeFmt, digits] = await Promise.all([viewerTimeFormat(TIME), viewerDigits()]);
  const user = await requireUser();
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const [edge] = await db()
    .select()
    .from(edges)
    .where(and(eq(edges.id, id), eq(edges.ownerId, user.id)))
    .limit(1);
  if (!edge) notFound();

  const radioRows = await db()
    .select()
    .from(radios)
    .where(eq(radios.edgeId, edge.id))
    .orderBy(asc(radios.createdAt));
  const radioIds = radioRows.map((r) => r.id);
  const [nodes, recent, online, managedRows, myBrokers, observerLinks] = await Promise.all([
    radioIds.length
      ? db()
          .select()
          .from(discoveredNodes)
          .where(inArray(discoveredNodes.radioId, radioIds))
          .orderBy(asc(discoveredNodes.name))
      : Promise.resolve([]),
    db()
      .select()
      .from(commands)
      .where(eq(commands.edgeId, edge.id))
      .orderBy(desc(commands.queuedAt))
      .limit(15),
    edgesOnline(redis(), [edge.id]),
    radioIds.length
      ? db()
          .select({ id: repeaters.id, radioId: repeaters.radioId, publicKey: repeaters.publicKey })
          .from(repeaters)
          .where(and(eq(repeaters.ownerId, user.id), inArray(repeaters.radioId, radioIds)))
      : Promise.resolve([]),
    db().select().from(mqttBrokers).where(eq(mqttBrokers.ownerId, user.id)).orderBy(asc(mqttBrokers.name)),
    radioIds.length
      ? db().select().from(radioObserverBrokers).where(inArray(radioObserverBrokers.radioId, radioIds))
      : Promise.resolve([]),
  ]);
  const managed = new Map(managedRows.map((m) => [`${m.radioId}:${m.publicKey}`, m.id]));
  const isOnline = online.has(edge.id);
  const ports = (edge.inventory ?? []) as SerialPortInfo[];
  const radioName = new Map(radioRows.map((r) => [r.id, r.name]));
  const nodeName = new Map(nodes.map((n) => [n.publicKey, n.name]));
  // Latest status check per node.
  const lastCheck = new Map<string, (typeof recent)[number]>();
  for (const c of recent)
    if (c.targetPublicKey && !lastCheck.has(c.targetPublicKey)) lastCheck.set(c.targetPublicKey, c);
  const revoked = !!edge.revokedAt;
  const version = revoked ? null : edgeVersion(edge);
  const device = edge.device as EdgeDevice | null;
  const can = (feature: string) => !device || device.features.includes(feature);
  const ownRadio = revoked ? null : await deviceRadio(db(), edge);

  const installs = new Map(
    await Promise.all(
      radioRows
        .filter((r) => r.status === "active" && r.transport !== "onboard")
        .map(async (r) => [r.id, await lastInstall(db(), r.id)] as const),
    ),
  );

  const chosenBrokers = (radioId: string) =>
    observerLinks.filter((l) => l.radioId === radioId).map((l) => l.brokerId);
  /** What the edge reports of a radio's brokers, and those a device was not sent. */
  const observerStates = (r: (typeof radioRows)[number]) => {
    const chosen = chosenBrokers(r.id);
    const problems = deviceBrokerProblems(
      device,
      r.observerRegion ?? "",
      myBrokers.filter((b) => chosen.includes(b.id)),
    );
    return [
      ...r.observerStatus.filter((s) => !problems.has(s.brokerId)),
      ...[...problems].map(([brokerId, error]) => ({ brokerId, state: "error", error })),
    ];
  };
  const transport = (r: (typeof radioRows)[number]) => transportLabel(r.transportConfig as TransportConfig);

  return (
    <div className="grid max-w-6xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/edges" className="hover:text-foreground">
              Connected radios
            </Link>{" "}
            / Edge
          </>
        }
        title={edge.name}
        badge={<EdgeStatusBadge online={isOnline} revoked={revoked} everSeen={!!edge.lastSeenAt} />}
        description={
          <>
            Key <span className="font-mono text-primary-strong">atl_edge_{edge.keyPrefix}_…</span>
            {device ? ` · on ${device.board}` : ""}
            {edge.agentVersion ? ` · ${device ? "firmware" : "agent"} ${edge.agentVersion}` : ""} · last seen{" "}
            {isOnline ? "now" : <TimeAgo date={edge.lastSeenAt} />}
            {edge.radioSetAppliedVersion < edge.radioSetVersion ? " · radio changes not yet applied" : ""}
          </>
        }
        actions={
          <>
            <MuteButton
              type="edge"
              id={edge.id}
              muted={await isMuted(db(), user.id, { type: "edge", id: edge.id })}
            />
            <KeyActions
              edgeId={edge.id}
              name={edge.name}
              revoked={revoked}
              publicUrl={env().ATALAYA_PUBLIC_URL}
              image={env().ATALAYA_EDGE_IMAGE}
            />
          </>
        }
      />

      {revoked ? (
        <Alert variant="destructive">This edge&apos;s key is revoked. It cannot connect again.</Alert>
      ) : null}
      {version ? <VersionNotice version={version} device={!!device} /> : null}

      {ownRadio ? <DeviceRadioCard edgeId={edge.id} radio={ownRadio} /> : null}

      {radioRows.length === 0 && !device ? (
        <p className="rounded-[14px] border border-dashed border-primary-selected bg-card p-5 text-[13px] text-muted-foreground">
          No radios on this edge yet.{" "}
          {isOnline ? "Add one below; the edge tests it right away." : "Add one once the edge is online."}
        </p>
      ) : null}

      {radioRows.map((r) => {
        const info = r.selfInfo as RadioInfo | null;
        const radioNodes = nodes.filter((n) => n.radioId === r.id);
        const showInfo = info && r.status !== "test_failed";
        // Managed as itself: a device that runs this edge, or a radio that takes commands.
        const own = r.status === "active" && (r.transport === "onboard" ? !!device : takesCommands(r));
        const lastInstalled = installs.get(r.id) ?? null;
        // It was found after all.
        const install =
          lastInstalled?.state === "unreached" && r.linkStatus === "connected" ? null : lastInstalled;
        const at = r.transportConfig as TransportConfig;
        const observer =
          device && !device.observer ? (
            <p className="text-[13px] text-muted-foreground">
              This device publishes to the MQTT brokers set on the device itself, not to those in Atalaya.
            </p>
          ) : (
            <ObserverForm
              radioId={r.id}
              region={r.observerRegion}
              chosen={chosenBrokers(r.id)}
              brokers={myBrokers.map(({ id, name, url }) => ({ id, name, host: new URL(url).hostname }))}
              services={servicesFor(device)
                .filter((s) => !myBrokers.some((b) => isService(b, s)))
                .map((s) => ({
                  name: s.name,
                  host: new URL(s.url).hostname,
                  plain: s.url.startsWith("mqtt:"),
                }))}
              status={observerStates(r)}
              edgeTooOld={edge.protocolVersion !== null && edge.protocolVersion < OBSERVER_PROTOCOL_VERSION}
              {...(device?.observer
                ? {
                    note: `This device holds ${device.observer.maxBrokers} broker connections, with those set on the device itself, which Atalaya leaves alone.`,
                  }
                : {})}
            />
          );
        return (
          <section
            key={r.id}
            aria-label={r.name}
            className="grid grid-cols-[minmax(0,1fr)] gap-4 rounded-[20px] border border-border bg-card p-5 max-sm:p-4"
          >
            <div className="flex flex-wrap items-center gap-3.5">
              <span className="relative grid size-[52px] shrink-0 place-items-center rounded-[14px] bg-primary-soft text-primary-strong">
                <RadioIcon />
                <span
                  aria-hidden
                  className={cn(
                    "absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-card",
                    r.status === "active" && isOnline && r.linkStatus === "connected"
                      ? "bg-success"
                      : r.status === "active" && isOnline
                        ? "bg-warning"
                        : "bg-neutral",
                  )}
                />
              </span>
              <div className="grid min-w-44 flex-1 gap-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-lg font-semibold">{r.name}</h2>
                  <RadioStatusBadge status={r.status} />
                  {r.status === "active" && isOnline ? <LinkBadge state={r.linkStatus} /> : null}
                </div>
                <div className="text-[13px] text-muted-foreground">
                  {showInfo ? (
                    <>
                      {info.model ?? "MeshCore companion"}
                      {info.firmware ? ` · firmware ${info.firmware}` : ""} · public key{" "}
                      <span className="font-mono text-primary-strong">{shortKey(info.publicKey)}</span> ·{" "}
                    </>
                  ) : null}
                  {transport(r)}
                </div>
                {r.status === "active" && info?.contacts ? <ContactsLine contacts={info.contacts} /> : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {r.status === "tested" ? (
                  <ActionButton
                    action={confirmRadioAction}
                    fields={{ radioId: r.id }}
                    variant="default"
                    size="default"
                  >
                    Confirm radio →
                  </ActionButton>
                ) : null}
                {["draft", "test_failed", "tested", "disabled"].includes(r.status) ? (
                  <ActionButton action={testRadioAction} fields={{ radioId: r.id }} size="default">
                    {r.status === "draft" ? "Test" : "Test again"}
                  </ActionButton>
                ) : null}
                {r.status === "active" ? (
                  <ActionButton
                    action={disableRadioAction}
                    fields={{ radioId: r.id }}
                    size="default"
                    confirm={`Disable ${r.name}? The edge closes its link.`}
                  >
                    Disable
                  </ActionButton>
                ) : null}
                {r.status === "disabled" && r.confirmedAt ? (
                  <ActionButton action={enableRadioAction} fields={{ radioId: r.id }} size="default">
                    Enable
                  </ActionButton>
                ) : null}
                {r.status !== "active" && r.status !== "testing" ? (
                  <ActionButton
                    action={removeRadioAction}
                    fields={{ radioId: r.id }}
                    variant="destructive-outline"
                    size="default"
                    confirm={`Remove ${r.name}?`}
                  >
                    Remove
                  </ActionButton>
                ) : null}
              </div>
            </div>

            {r.status === "test_failed" && r.lastTestError ? (
              <Alert variant="destructive">{r.lastTestError}</Alert>
            ) : null}
            {r.status === "active" && r.linkError && install?.state !== "installing" ? (
              <Alert variant="destructive">{r.linkError}</Alert>
            ) : null}
            {r.status === "tested" ? (
              <Alert variant="info">
                This is what answered the test. If it is the radio you expect, confirm it to keep it
                connected.
              </Alert>
            ) : null}
            {showInfo && radioStats(info, digits).length ? (
              <StatGrid stats={radioStats(info, digits)} />
            ) : null}
            {r.status === "active" ? (
              <FirmwareSection radio={r} install={install} able={canInstall(r, edge)} online={isOnline} />
            ) : null}
            {!device &&
            r.confirmedAt &&
            r.status !== "testing" &&
            install?.state !== "installing" &&
            (at.kind === "usb" || at.kind === "tcp") ? (
              <ConnectionForm
                key={transport(r)}
                radioId={r.id}
                now={at}
                ports={ports}
                open={install?.state === "unreached"}
              />
            ) : null}
            {own ? (
              <DeviceSection
                radio={r}
                device={device}
                online={isOnline && r.linkStatus === "connected"}
                observer={observer}
              />
            ) : null}
            {/* Managed as itself, the radio has this among its settings above. */}
            {r.status === "active" && !own && info && (info.pathHashSize || r.settings.pathHashSize) ? (
              <PathHashForm
                radioId={r.id}
                {...(info.pathHashSize ? { current: info.pathHashSize } : {})}
                {...(r.settings.pathHashSize ? { wanted: r.settings.pathHashSize } : {})}
                {...(info.settingsError ? { error: info.settingsError } : {})}
              />
            ) : null}
            {/* And this on a tab. */}
            {r.status === "active" && !own ? observer : null}

            {r.status === "active" && !can(DEVICE_FEATURES.nodes) ? (
              <p className="text-[13px] text-muted-foreground">
                This device does not reach other nodes for Atalaya, so it cannot manage repeaters. If its
                firmware is up to date, turn it on in the device&apos;s console:{" "}
                <code>set atalaya.nodes on</code>
              </p>
            ) : null}
            {r.status === "active" && can(DEVICE_FEATURES.nodes) ? (
              <div className="grid gap-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-base font-semibold">Nodes this radio has heard</h3>
                  <ActionButton action={discoverNodesAction} fields={{ radioId: r.id }} variant="ghost">
                    Refresh
                  </ActionButton>
                </div>
                {radioNodes.length === 0 ? (
                  <p className="text-[13px] text-muted-foreground">None yet.</p>
                ) : (
                  <NodesHeard
                    nodes={radioNodes.map((n) => {
                      const check = lastCheck.get(n.publicKey);
                      const repeaterId = managed.get(`${r.id}:${n.publicKey}`);
                      return {
                        publicKey: n.publicKey,
                        name: n.name,
                        nodeType: n.nodeType,
                        heardAt: n.lastAdvertAt?.getTime() ?? null,
                        shortKey: shortKey(n.publicKey),
                        check: check ? (
                          <span className="flex flex-wrap items-center gap-2">
                            <CommandStatusBadge status={check.status} />
                            <span className="text-foreground-2">{summarize(check, digits)}</span>
                          </span>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        ),
                        actions: (
                          <>
                            {repeaterId ? (
                              <Button asChild variant="ghost" size="sm" className="mr-1">
                                <Link href={`/repeaters/${repeaterId}`}>Open →</Link>
                              </Button>
                            ) : null}
                            {n.nodeType === "repeater" ? (
                              <ActionButton
                                action={checkNodeStatusAction}
                                fields={{ radioId: r.id, publicKey: n.publicKey }}
                                variant="outline"
                              >
                                Check status
                              </ActionButton>
                            ) : null}
                          </>
                        ),
                      };
                    })}
                  />
                )}
              </div>
            ) : null}
          </section>
        );
      })}

      {!revoked && !device ? (
        <Card>
          <CardHeader>
            <CardTitle>Add a radio</CardTitle>
            <CardDescription>
              {isOnline
                ? "The edge tests the radio as soon as you add it, and shows you what answered."
                : "The edge is offline. You can add a radio now and test it once the edge connects."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AddRadioForm
              edgeId={edge.id}
              ports={ports}
              allowSimulated={env().ATALAYA_DEV_RADIOS}
              radioCount={radioRows.length}
              testing={radioRows.some((r) => r.status === "testing")}
            />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="flex flex-row flex-wrap items-baseline justify-between gap-2">
          <CardTitle className="text-[17px]">Command history</CardTitle>
          <CardDescription>
            {recent.length} recent · newest first · saved before sending and replayed if the edge was offline
          </CardDescription>
        </CardHeader>
        <CardContent className="px-2">
          {recent.length === 0 ? (
            <p className="px-3 pb-2 text-[13px] text-muted-foreground">No commands yet.</p>
          ) : (
            <Table className="min-w-[760px]">
              <THead>
                <TR>
                  <TH>Time</TH>
                  <TH>Command</TH>
                  <TH>Via</TH>
                  <TH>Status</TH>
                  <TH>Took</TH>
                  <TH>Reply</TH>
                </TR>
              </THead>
              <TBody>
                {recent.map((c) => {
                  const pending = !["succeeded", "failed", "timeout", "cancelled"].includes(c.status);
                  return (
                    <TR key={c.id} className={pending ? "bg-surface" : undefined}>
                      <TD className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                        {timeFmt.format(c.queuedAt)}
                      </TD>
                      <TD className="whitespace-nowrap">
                        <span className="font-mono text-primary-strong">{commandName(c)}</span>
                        {c.targetPublicKey ? (
                          <span className="text-foreground-2">
                            {" "}
                            → {nodeName.get(c.targetPublicKey) ?? shortKey(c.targetPublicKey)}
                          </span>
                        ) : null}
                      </TD>
                      <TD className="whitespace-nowrap text-foreground-2">
                        {c.radioId ? radioName.get(c.radioId) : "—"}
                      </TD>
                      <TD>
                        <CommandStatusBadge status={c.status} />
                      </TD>
                      <TD className="whitespace-nowrap font-mono text-xs text-foreground-2">
                        {c.completedAt && c.sentAt
                          ? took(c.completedAt.getTime() - c.sentAt.getTime(), digits)
                          : "…"}
                      </TD>
                      <TD className="max-w-80 text-foreground-2 [overflow-wrap:anywhere]">
                        {summarize(c, digits) || "—"}
                      </TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {/* A device has none for radios. */}
      {device ? null : (
        <Card>
          <CardHeader>
            <CardTitle>Serial ports</CardTitle>
            <CardDescription>USB serial devices the edge can see.</CardDescription>
          </CardHeader>
          <CardContent>
            {ports.length === 0 ? (
              <p className="text-[13px] text-muted-foreground">
                {isOnline ? "None." : "Reported when the edge connects."}
              </p>
            ) : (
              <ul className="grid gap-1 text-[13px]">
                {ports.map((p) => (
                  <li key={p.path} className="font-mono text-xs [overflow-wrap:anywhere]">
                    {p.byId ?? p.path}
                    {p.product || p.manufacturer ? (
                      <span className="font-sans text-muted-foreground">
                        {" "}
                        — {p.product ?? p.manufacturer}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ContactsLine({ contacts }: { contacts: RadioContacts }) {
  const { ok, text } = describeContacts(contacts);
  return <div className={cn("text-[13px]", ok ? "text-muted-foreground" : "text-warning-fg")}>{text}</div>;
}
