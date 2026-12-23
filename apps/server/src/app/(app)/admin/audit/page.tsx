import { auditEvents, users } from "@atalaya/db";
import { count, desc, eq, like } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { requireSiteAdmin } from "@/server/auth/session";
import { db } from "@/server/db";
import { chainState, VERIFY_PATTERN } from "@/server/jobs/audit";
import { redis } from "@/server/redis";
import { verifyChainAction } from "./actions";
import { viewerTimeFormat } from "@/server/time-zone";

export const metadata: Metadata = { title: "Audit log" };

const TIME: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };

const reasonText = {
  hash: "its content no longer matches its hash: it was changed",
  link: "it does not point at the entry before it: an entry was removed or inserted",
  missing: "it was the newest entry of an earlier check, and is now gone or changed",
} as const;

/**
 * Site admins see the audit chain's integrity and account events. Events on edges, radios and
 * repeaters stay with the people who have access to them.
 */
export default async function AuditPage() {
  const timeFmt = await viewerTimeFormat(TIME);
  await requireSiteAdmin();
  const [state, [total], events] = await Promise.all([
    chainState(redis()),
    db().select({ n: count() }).from(auditEvents),
    db()
      .select({
        id: auditEvents.id,
        occurredAt: auditEvents.occurredAt,
        action: auditEvents.action,
        actorKind: auditEvents.actorKind,
        actor: users.name,
        details: auditEvents.details,
        resourceId: auditEvents.resourceId,
      })
      .from(auditEvents)
      .leftJoin(users, eq(users.id, auditEvents.actorUserId))
      .where(like(auditEvents.action, "user.%"))
      .orderBy(desc(auditEvents.id))
      .limit(100),
  ]);
  const names = new Map(
    (await db().select({ id: users.id, name: users.name }).from(users)).map((u) => [u.id, u.name]),
  );

  return (
    <div className="grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-6">
      <PageHeader
        crumb={
          <>
            <Link href="/settings" className="hover:text-foreground">
              Settings
            </Link>{" "}
            / Audit log
          </>
        }
        title="Audit log"
        description="Every action is appended to a hash chain that cannot be edited through the app. Each entry carries the hash of the one before, so a changed or removed entry breaks the chain."
      />

      <Card>
        <CardHeader className="flex-row flex-wrap items-start justify-between gap-3">
          <div className="grid gap-1.5">
            <CardTitle className="flex items-center gap-2">
              Chain integrity{" "}
              {!state ? (
                <Badge>Not checked yet</Badge>
              ) : state.ok ? (
                <Badge variant="success">Intact</Badge>
              ) : (
                <Badge variant="destructive">Broken</Badge>
              )}
            </CardTitle>
            <CardDescription>
              The whole chain is checked every night at 03:17 UTC ({VERIFY_PATTERN}) on a worker replica.
            </CardDescription>
          </div>
          <ActionButton action={verifyChainAction} fields={{}}>
            Check the whole chain now
          </ActionButton>
        </CardHeader>
        <CardContent className="grid gap-1 text-[13px]">
          <p>
            {total?.n ?? 0} entries in the log.
            {state
              ? ` Last check ${timeFmt.format(new Date(state.checkedAt))}: ${state.checked} entries verified${state.ok ? ", none changed or missing." : " before the break."}`
              : ""}
          </p>
          {state && !state.ok && state.broken ? (
            <p role="alert" className="text-destructive-fg">
              Entry {state.broken.id} fails: {reasonText[state.broken.reason]}. Restore the database from a
              backup taken before that entry, or investigate who has direct database access.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Account events</CardTitle>
          <CardDescription>
            The latest 100. Repeater activity is on each repeater&apos;s Activity tab.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-2">
          <Table className="min-w-[640px]">
            <THead>
              <TR>
                <TH>Time (UTC)</TH>
                <TH>Who</TH>
                <TH>What</TH>
                <TH>Account</TH>
              </TR>
            </THead>
            <TBody>
              {events.map((e) => (
                <TR key={e.id}>
                  <TD className="whitespace-nowrap font-mono text-xs text-muted-foreground">
                    {timeFmt.format(e.occurredAt)}
                  </TD>
                  <TD>{e.actorKind === "system" ? "Atalaya" : (e.actor ?? "Someone")}</TD>
                  <TD className="font-mono text-xs">{e.action}</TD>
                  <TD className="text-foreground-2">
                    {(e.resourceId && names.get(e.resourceId)) ||
                      (typeof e.details.username === "string" ? `@${e.details.username}` : "—")}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
