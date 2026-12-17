import { commands, discoveredNodes, edges, radios } from "@atalaya/db";
import type { RadioInfo, SerialPortInfo, TransportConfig } from "@atalaya/protocol";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { LiveRefresh } from "@/components/live-refresh";
import { CommandStatusBadge, EdgeStatusBadge, LinkBadge, RadioStatusBadge } from "@/components/status-badges";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { env } from "@/env";
import { shortKey, timeAgo } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { edgesOnline } from "@/server/gateway/bus";
import { redis } from "@/server/redis";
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
import { KeyActions } from "./key-actions";

export const metadata: Metadata = { title: "Edge" };

function transportLabel(t: TransportConfig): string {
  if (t.kind === "usb") return `USB ${t.path}`;
  if (t.kind === "tcp") return `TCP ${t.host}:${t.port}`;
  return `Simulated (${t.seed})`;
}

function RadioFacts({ info }: { info: RadioInfo }) {
  const facts: [string, string][] = [
    ["Name", info.name],
    ["Public key", shortKey(info.publicKey)],
    ...(info.firmware ? [["Firmware", info.firmware] as [string, string]] : []),
    ...(info.radio
      ? [
          [
            "Radio",
            `${info.radio.freqMHz} MHz · BW ${info.radio.bwKHz} kHz · SF${info.radio.sf} · CR ${info.radio.cr}`,
          ] as [string, string],
        ]
      : []),
    ...(info.batteryMv ? [["Battery", `${(info.batteryMv / 1000).toFixed(2)} V`] as [string, string]] : []),
  ];
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
      {facts.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="font-mono text-xs leading-5">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function summarize(cmd: { status: string; error: string | null; result: unknown }): string {
  if (cmd.error) return cmd.error;
  const results = (cmd.result as { results?: { ok: boolean; data?: unknown; error?: string }[] } | null)
    ?.results;
  if (!results) return "";
  const failed = results.find((r) => !r.ok);
  if (failed) return failed.error ?? "failed";
  const last = results.at(-1)?.data;
  if (Array.isArray(last)) return `${last.length} item(s)`;
  if (last && typeof last === "object") {
    const o = last as Record<string, unknown>;
    if ("batteryMv" in o)
      return `battery ${(Number(o.batteryMv) / 1000).toFixed(2)} V, noise ${o.noiseFloor} dBm, uptime ${Math.round(Number(o.uptimeS) / 3600)} h`;
  }
  return `${results.length} operation(s) ok`;
}

export default async function EdgePage({ params }: { params: Promise<{ id: string }> }) {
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
  const [nodes, recent, online] = await Promise.all([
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
  ]);
  const isOnline = online.has(edge.id);
  const ports = (edge.inventory ?? []) as SerialPortInfo[];
  const radioName = new Map(radioRows.map((r) => [r.id, r.name]));
  const nodeName = new Map(nodes.map((n) => [n.publicKey, n.name]));
  // Latest status check per node.
  const lastCheck = new Map<string, (typeof recent)[number]>();
  for (const c of recent)
    if (c.targetPublicKey && !lastCheck.has(c.targetPublicKey)) lastCheck.set(c.targetPublicKey, c);
  const revoked = !!edge.revokedAt;

  return (
    <div className="grid max-w-5xl gap-6">
      <LiveRefresh edgeId={edge.id} />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <Link href="/edges" className="text-sm text-muted-foreground hover:text-foreground">
            ← Edges
          </Link>
          <h1 className="flex items-center gap-3 text-2xl font-semibold tracking-tight">
            {edge.name}
            <EdgeStatusBadge online={isOnline} revoked={revoked} everSeen={!!edge.lastSeenAt} />
          </h1>
          <p className="text-sm text-muted-foreground">
            Key <span className="font-mono">atl_edge_{edge.keyPrefix}_…</span>
            {edge.agentVersion ? ` · agent ${edge.agentVersion}` : ""} · last seen{" "}
            {isOnline ? "now" : timeAgo(edge.lastSeenAt)}
            {edge.radioSetAppliedVersion < edge.radioSetVersion ? " · radio changes not yet applied" : ""}
          </p>
        </div>
        <KeyActions
          edgeId={edge.id}
          name={edge.name}
          revoked={revoked}
          publicUrl={env().ATALAYA_PUBLIC_URL}
          image={env().ATALAYA_EDGE_IMAGE}
        />
      </header>

      {revoked ? (
        <Alert variant="destructive">This edge&apos;s key is revoked. It cannot connect again.</Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Radios</CardTitle>
          <CardDescription>
            Each radio is tested by the edge before you confirm it. Confirmed radios stay connected and
            reconnect on their own.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          {radioRows.length === 0 ? <p className="text-sm text-muted-foreground">No radios yet.</p> : null}
          {radioRows.map((r) => {
            const info = r.selfInfo as RadioInfo | null;
            const radioNodes = nodes.filter((n) => n.radioId === r.id);
            return (
              <section
                key={r.id}
                className="grid gap-3 rounded-md border border-border p-4"
                aria-label={r.name}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-medium">{r.name}</h3>
                    <RadioStatusBadge status={r.status} />
                    {r.status === "active" ? <LinkBadge state={r.linkStatus} /> : null}
                    <span className="text-xs text-muted-foreground">
                      {transportLabel(r.transportConfig as TransportConfig)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {r.status === "tested" ? (
                      <ActionButton action={confirmRadioAction} fields={{ radioId: r.id }} variant="default">
                        Confirm radio
                      </ActionButton>
                    ) : null}
                    {["draft", "test_failed", "tested", "disabled"].includes(r.status) ? (
                      <ActionButton action={testRadioAction} fields={{ radioId: r.id }}>
                        {r.status === "draft" ? "Test" : "Test again"}
                      </ActionButton>
                    ) : null}
                    {r.status === "active" ? (
                      <ActionButton
                        action={disableRadioAction}
                        fields={{ radioId: r.id }}
                        confirm={`Disable ${r.name}? The edge closes its link.`}
                      >
                        Disable
                      </ActionButton>
                    ) : null}
                    {r.status === "disabled" && r.confirmedAt ? (
                      <ActionButton action={enableRadioAction} fields={{ radioId: r.id }}>
                        Enable
                      </ActionButton>
                    ) : null}
                    {r.status !== "active" && r.status !== "testing" ? (
                      <ActionButton
                        action={removeRadioAction}
                        fields={{ radioId: r.id }}
                        variant="ghost"
                        className="text-destructive"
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
                {r.status === "active" && r.linkError ? (
                  <Alert variant="destructive">{r.linkError}</Alert>
                ) : null}
                {info && r.status !== "test_failed" ? <RadioFacts info={info} /> : null}
                {r.status === "tested" ? (
                  <p className="text-sm text-muted-foreground">
                    If this is the radio you expect, confirm it to connect it for good.
                  </p>
                ) : null}
                {r.status === "active" ? (
                  <div className="grid gap-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-sm font-medium">Nodes this radio has heard</h4>
                      <ActionButton action={discoverNodesAction} fields={{ radioId: r.id }} variant="ghost">
                        Refresh
                      </ActionButton>
                    </div>
                    {radioNodes.length === 0 ? (
                      <p className="text-sm text-muted-foreground">None yet.</p>
                    ) : (
                      <Table>
                        <THead>
                          <TR>
                            <TH>Node</TH>
                            <TH>Type</TH>
                            <TH>Last advert</TH>
                            <TH>Last check</TH>
                            <TH className="text-right">
                              <span className="sr-only">Actions</span>
                            </TH>
                          </TR>
                        </THead>
                        <TBody>
                          {radioNodes.map((n) => {
                            const check = lastCheck.get(n.publicKey);
                            return (
                              <TR key={n.publicKey}>
                                <TD>
                                  <p className="font-medium">{n.name}</p>
                                  <p className="font-mono text-xs text-muted-foreground">
                                    {shortKey(n.publicKey)}
                                  </p>
                                </TD>
                                <TD className="capitalize text-muted-foreground">{n.nodeType}</TD>
                                <TD className="text-muted-foreground">{timeAgo(n.lastAdvertAt)}</TD>
                                <TD className="max-w-64 text-xs">
                                  {check ? (
                                    <span className="flex flex-wrap items-center gap-2">
                                      <CommandStatusBadge status={check.status} />
                                      <span className="text-muted-foreground">{summarize(check)}</span>
                                    </span>
                                  ) : (
                                    <span className="text-muted-foreground">—</span>
                                  )}
                                </TD>
                                <TD className="text-right">
                                  {n.nodeType === "repeater" ? (
                                    <ActionButton
                                      action={checkNodeStatusAction}
                                      fields={{ radioId: r.id, publicKey: n.publicKey }}
                                      variant="ghost"
                                    >
                                      Check status
                                    </ActionButton>
                                  ) : null}
                                </TD>
                              </TR>
                            );
                          })}
                        </TBody>
                      </Table>
                    )}
                  </div>
                ) : null}
              </section>
            );
          })}
        </CardContent>
      </Card>

      {!revoked ? (
        <Card>
          <CardHeader>
            <CardTitle>Add a radio</CardTitle>
            <CardDescription>
              {isOnline
                ? "The edge tests the radio as soon as you add it."
                : "The edge is offline. You can add a radio now and test it once the edge connects."}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <AddRadioForm
              edgeId={edge.id}
              ports={ports}
              allowSimulated={env().ATALAYA_DEV_RADIOS}
              radioCount={radioRows.length}
            />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Recent commands</CardTitle>
          <CardDescription>
            Commands are stored before they are sent and replayed if the edge was offline.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-2">
          {recent.length === 0 ? (
            <p className="px-3 pb-2 text-sm text-muted-foreground">No commands yet.</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>Queued</TH>
                  <TH>Radio</TH>
                  <TH>Command</TH>
                  <TH>Status</TH>
                  <TH>Result</TH>
                </TR>
              </THead>
              <TBody>
                {recent.map((c) => (
                  <TR key={c.id}>
                    <TD className="whitespace-nowrap text-muted-foreground">{timeAgo(c.queuedAt)}</TD>
                    <TD>{c.radioId ? radioName.get(c.radioId) : "—"}</TD>
                    <TD>
                      <span className="font-mono text-xs">{c.kind}</span>
                      {c.targetPublicKey ? (
                        <span className="text-xs text-muted-foreground">
                          {" "}
                          → {nodeName.get(c.targetPublicKey) ?? shortKey(c.targetPublicKey)}
                        </span>
                      ) : null}
                    </TD>
                    <TD>
                      <CommandStatusBadge status={c.status} />
                    </TD>
                    <TD className="max-w-72 text-xs text-muted-foreground">
                      {summarize(c)}
                      {c.completedAt && c.sentAt
                        ? ` · ${((c.completedAt.getTime() - c.sentAt.getTime()) / 1000).toFixed(1)} s`
                        : ""}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Serial ports</CardTitle>
          <CardDescription>USB serial devices the edge can see.</CardDescription>
        </CardHeader>
        <CardContent>
          {ports.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {isOnline ? "None." : "Reported when the edge connects."}
            </p>
          ) : (
            <ul className="grid gap-1 text-sm">
              {ports.map((p) => (
                <li key={p.path} className="font-mono text-xs">
                  {p.byId ?? p.path}
                  {p.product || p.manufacturer ? (
                    <span className="font-sans text-muted-foreground"> — {p.product ?? p.manufacturer}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
