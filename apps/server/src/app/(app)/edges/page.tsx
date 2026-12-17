import { edges, radios } from "@atalaya/db";
import { count, desc, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { LiveRefresh } from "@/components/live-refresh";
import { EdgeStatusBadge } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { timeAgo } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { edgesOnline } from "@/server/gateway/bus";
import { redis } from "@/server/redis";
import { env } from "@/env";
import { CreateEdgeForm } from "./create-edge-form";

export const metadata: Metadata = { title: "Edges" };

export default async function EdgesPage() {
  const user = await requireUser();
  const rows = await db()
    .select({
      id: edges.id,
      name: edges.name,
      keyPrefix: edges.keyPrefix,
      lastSeenAt: edges.lastSeenAt,
      revokedAt: edges.revokedAt,
      agentVersion: edges.agentVersion,
      radioSetVersion: edges.radioSetVersion,
      radioSetAppliedVersion: edges.radioSetAppliedVersion,
      radios: count(radios.id),
    })
    .from(edges)
    .leftJoin(radios, eq(radios.edgeId, edges.id))
    .where(eq(edges.ownerId, user.id))
    .groupBy(edges.id)
    .orderBy(desc(edges.createdAt));
  const online = await edgesOnline(
    redis(),
    rows.map((r) => r.id),
  );

  return (
    <div className="grid max-w-5xl gap-6">
      <LiveRefresh />
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Edges</h1>
        <p className="text-sm text-muted-foreground">
          An edge runs next to your companion radios and connects them to Atalaya. It needs only its key and
          this server&apos;s address; radios are added here once it is online.
        </p>
      </header>
      <Card>
        <CardHeader>
          <CardTitle>New edge</CardTitle>
          <CardDescription>Creates an API key for one edge client.</CardDescription>
        </CardHeader>
        <CardContent>
          <CreateEdgeForm publicUrl={env().ATALAYA_PUBLIC_URL} image={env().ATALAYA_EDGE_IMAGE} />
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Your edges</CardTitle>
        </CardHeader>
        <CardContent className="px-2">
          {rows.length === 0 ? (
            <p className="px-3 pb-2 text-sm text-muted-foreground">No edges yet.</p>
          ) : (
            <Table>
              <THead>
                <TR>
                  <TH>Edge</TH>
                  <TH>Status</TH>
                  <TH>Radios</TH>
                  <TH>Radio sync</TH>
                  <TH>Last seen</TH>
                </TR>
              </THead>
              <TBody>
                {rows.map((e) => (
                  <TR key={e.id}>
                    <TD>
                      <Link href={`/edges/${e.id}`} className="font-medium hover:underline">
                        {e.name}
                      </Link>
                      <p className="font-mono text-xs text-muted-foreground">atl_edge_{e.keyPrefix}_…</p>
                    </TD>
                    <TD>
                      <EdgeStatusBadge
                        online={online.has(e.id)}
                        revoked={!!e.revokedAt}
                        everSeen={!!e.lastSeenAt}
                      />
                    </TD>
                    <TD className="tabular-nums">{e.radios}</TD>
                    <TD>
                      {e.radioSetAppliedVersion >= e.radioSetVersion ? (
                        <span className="text-sm text-muted-foreground">Up to date</span>
                      ) : (
                        <Badge variant="warning">Pending</Badge>
                      )}
                    </TD>
                    <TD className="text-muted-foreground">
                      {online.has(e.id) ? "now" : timeAgo(e.lastSeenAt)}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
