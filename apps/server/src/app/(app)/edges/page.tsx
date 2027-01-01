import { edges, radios } from "@atalaya/db";
import { FLASH_BOARDS } from "@atalaya/driver-meshcore";
import type { RadioInfo, TransportConfig } from "@atalaya/protocol";
import { asc, desc, eq, inArray } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { ServerVersion } from "@/components/server-version";
import { EdgeStatusBadge, LinkBadge, RadioStatusBadge } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { env } from "@/env";
import { TimeAgo } from "@/components/time-ago";
import { edgeVersion } from "@/lib/edge-version";
import { transportLabel } from "@/lib/transport-label";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { edgesOnline } from "@/server/gateway/bus";
import { redis } from "@/server/redis";
import { CreateEdgeForm } from "./create-edge-form";

export const metadata: Metadata = { title: "Connected radios" };

function EdgeIcon() {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-7"
    >
      <rect x="4" y="9" width="24" height="15" rx="2.5" />
      <path d="M9 24v3M23 24v3M9 14h6M9 18h4" />
      <circle cx="22" cy="16.5" r="1.6" />
    </svg>
  );
}

export default async function ConnectedRadiosPage() {
  const user = await requireUser();
  const edgeRows = await db()
    .select()
    .from(edges)
    .where(eq(edges.ownerId, user.id))
    .orderBy(desc(edges.createdAt));
  const ids = edgeRows.map((e) => e.id);
  const [radioRows, online] = await Promise.all([
    ids.length
      ? db().select().from(radios).where(inArray(radios.edgeId, ids)).orderBy(asc(radios.createdAt))
      : Promise.resolve([]),
    edgesOnline(redis(), ids),
  ]);
  const activeRadios = radioRows.filter((r) => r.status === "active");
  const connected = activeRadios.filter((r) => r.linkStatus === "connected" && online.has(r.edgeId)).length;

  return (
    <div className="grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/settings" className="hover:text-foreground">
              Settings
            </Link>{" "}
            / Connected radios
          </>
        }
        title="Connected radios"
        description={`${activeRadios.length} ${activeRadios.length === 1 ? "radio" : "radios"} · ${connected} connected. Each radio has an edge that connects it to Atalaya: a small client on the computer it is plugged into, or part of its own firmware.`}
      />

      <div className="grid gap-3">
        {edgeRows.length === 0 ? (
          <p className="rounded-[14px] border border-dashed border-primary-selected bg-card p-5 text-[13px] text-muted-foreground">
            No edges yet. Set up a device below, whose radio adds itself. Or create an edge, run it next to
            your radio, then add the radio on its page.
          </p>
        ) : null}
        {edgeRows.map((e) => {
          const isOnline = online.has(e.id);
          const version = e.revokedAt ? null : edgeVersion(e);
          const mine = radioRows.filter((r) => r.edgeId === e.id);
          return (
            <Link
              key={e.id}
              href={`/edges/${e.id}`}
              className="flex items-start gap-3 rounded-[14px] border border-border bg-card p-3 hover:border-primary-selected hover:bg-surface"
            >
              <span className="relative grid size-11 shrink-0 place-items-center rounded-xl bg-primary-soft text-primary-strong">
                <EdgeIcon />
                <span
                  aria-hidden
                  className={cn(
                    "absolute -right-0.5 -bottom-0.5 size-3 rounded-full border-2 border-card",
                    e.revokedAt ? "bg-destructive" : isOnline ? "bg-success" : "bg-neutral",
                  )}
                />
              </span>
              <span className="grid min-w-0 flex-1 gap-1">
                <span className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{e.name}</span>
                  <span className="flex flex-wrap gap-1.5">
                    {version ? (
                      <Badge variant={version.state === "outdated" ? "warning" : "destructive"}>
                        {version.state === "newer" ? "Newer than the server" : "Out of date"}
                      </Badge>
                    ) : null}
                    <EdgeStatusBadge online={isOnline} revoked={!!e.revokedAt} everSeen={!!e.lastSeenAt} />
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">
                  Edge <span className="font-mono text-primary-strong">atl_edge_{e.keyPrefix}</span>
                  {e.agentVersion ? ` · agent ${e.agentVersion}` : ""} · last seen{" "}
                  {isOnline ? "now" : <TimeAgo date={e.lastSeenAt} />}
                  {e.radioSetAppliedVersion < e.radioSetVersion ? " · radio changes pending" : ""}
                </span>
                {mine.length ? (
                  <span className="mt-1.5 grid gap-1.5">
                    {mine.map((r) => (
                      <span
                        key={r.id}
                        className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] bg-surface px-3 py-2 text-xs"
                      >
                        <span className="text-[13px] font-semibold">{r.name}</span>
                        <span className="text-muted-foreground">
                          {transportLabel(r.transportConfig as TransportConfig)}
                        </span>
                        <span className="ml-auto flex gap-1.5">
                          {(r.selfInfo as RadioInfo | null)?.update?.version && r.status === "active" ? (
                            <Badge variant="primary">New firmware</Badge>
                          ) : null}
                          <RadioStatusBadge status={r.status} />
                          {r.status === "active" && isOnline ? <LinkBadge state={r.linkStatus} /> : null}
                        </span>
                      </span>
                    ))}
                  </span>
                ) : (
                  <span className="mt-1 text-xs text-muted-foreground">
                    {e.revokedAt
                      ? "Revoked."
                      : isOnline
                        ? e.device
                          ? "Its radio is not attached. Open it to see why."
                          : "No radios yet. Open it to add one."
                        : "No radios yet."}
                  </span>
                )}
              </span>
            </Link>
          );
        })}
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Add an edge</CardTitle>
          <CardDescription>Choose where it runs.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2">
          <section className="flex min-w-0 flex-col items-start gap-3 rounded-[14px] border border-primary-line bg-primary-soft p-5">
            <h3 className="font-display text-base font-semibold">On the radio itself</h3>
            <p className="text-sm text-foreground-2">
              Plug a {FLASH_BOARDS.map((b) => b.label).join(" or ")} into this computer. Atalaya installs the
              firmware and sets it up from your browser. After that it needs only power and Wi-Fi.
            </p>
            <Button asChild>
              <Link href="/edges/setup">Set up a device</Link>
            </Button>
            <p className="text-[13px] text-foreground-2">
              Has the firmware already? Create an edge “on a computer”, and choose “On a MeshCore device” for
              the lines to type.
            </p>
          </section>
          {/* The lines to run it with need the width. */}
          <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3 rounded-[14px] border border-border p-5 lg:has-[[role=tablist]]:col-span-2">
            <h3 className="font-display text-base font-semibold">On a computer</h3>
            <p className="text-sm text-foreground-2">
              Runs in Docker next to one or more radios, for example on a Raspberry Pi. It needs only an API
              key and this server&apos;s address.
            </p>
            <CreateEdgeForm publicUrl={env().ATALAYA_PUBLIC_URL} image={env().ATALAYA_EDGE_IMAGE} />
          </section>
        </CardContent>
      </Card>
      {activeRadios.length === 0 && edgeRows.some((e) => online.has(e.id)) ? (
        <Badge variant="primary" className="justify-self-start">
          An edge is online: open it to add a radio
        </Badge>
      ) : null}
      <ServerVersion />
    </div>
  );
}
