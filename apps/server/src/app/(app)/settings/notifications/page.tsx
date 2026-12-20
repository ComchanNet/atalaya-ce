import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { mailer } from "@/server/mail";
import { CATALOGUE, eventsFor, UNREACHABLE_HOUR_CHOICES } from "@/server/notifications/catalogue";
import { listDevices } from "@/server/notifications/devices";
import { unreachableHours, userPreferences } from "@/server/notifications/preferences";
import { edges, repeaters } from "@atalaya/db";
import { inArray } from "drizzle-orm";
import { mutesOf, quietHoursOf } from "@/server/notifications/noise";
import { pushWebConfig } from "@/server/push";
import { viewerTimeZone } from "@/server/time-zone";
import { MutedList, type MutedRow } from "./muted-list";
import { QuietHoursForm } from "./quiet-hours-form";
import { EventSwitches } from "./event-switches";
import { PushCard } from "./push-card";

export const metadata: Metadata = { title: "Notifications" };

export default async function NotificationsPage() {
  const user = await requireUser();
  const events = eventsFor(user);
  const push = pushWebConfig();
  const [prefs, hours, devices, quiet, zone, muted] = await Promise.all([
    userPreferences(db(), user.id, events),
    unreachableHours(db(), user.id),
    push ? listDevices(db(), user.id) : Promise.resolve([]),
    quietHoursOf(db(), [user.id]).then((m) => m.get(user.id) ?? null),
    viewerTimeZone(),
    mutedRows(user.id),
  ]);
  const rows = events.map((e) => ({
    event: e,
    label: CATALOGUE[e].label,
    description: CATALOGUE[e].description,
    email: prefs[e]!.email,
    push: prefs[e]!.push,
    ...(e === "repeater.unreachable" ? { unreachableHours: hours } : {}),
  }));

  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <Link href="/settings" className="hover:text-foreground">
            Settings
          </Link>
        }
        title="Notifications"
      />

      <Card>
        <CardHeader>
          <CardTitle>Email</CardTitle>
          <CardDescription>
            Notifications are sent to <span className="font-medium text-foreground">{user.email}</span>. A
            site admin manages your email address.
          </CardDescription>
        </CardHeader>
        {mailer().kind === "log" ? (
          <CardContent>
            <Alert variant="info">
              Email is not configured on this server, so notifications are written to the server log instead.
            </Alert>
          </CardContent>
        ) : null}
      </Card>

      {push ? (
        <Card>
          <CardHeader>
            <CardTitle>Push</CardTitle>
            <CardDescription>
              Notifications on this computer or phone, even when Atalaya is closed. Turn it on in each browser
              you want them in. Push goes through Google&apos;s Firebase service, so it carries only a title,
              a short message and a link, never settings or keys.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <PushCard
              config={push}
              userId={user.id}
              devices={devices.map((d) => ({
                id: d.id,
                label: d.label,
                lastSentAt: d.lastSentAt,
                disabled: d.disabledAt !== null,
                lastError: d.lastError,
              }))}
            />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>What to tell you about</CardTitle>
          <CardDescription>
            Choose what you hear about. Every email has a link to stop that kind of email.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <EventSwitches rows={rows} hourChoices={UNREACHABLE_HOUR_CHOICES} push={push !== null} />
        </CardContent>
      </Card>

      {push ? (
        <Card>
          <CardHeader>
            <CardTitle>Quiet hours</CardTitle>
            <CardDescription>
              Push notifications wait until quiet hours end, then arrive as one summary. Email is still sent
              at once.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <QuietHoursForm initial={quiet} zone={zone} />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Muted</CardTitle>
          <CardDescription>
            You get no notifications about these, whatever is switched on above. Mute a repeater or an edge
            from its page.
          </CardDescription>
        </CardHeader>
        {muted.length ? (
          <CardContent>
            <MutedList rows={muted} />
          </CardContent>
        ) : null}
      </Card>
    </div>
  );
}

/** The user's mutes, named; mutes of things since deleted are left out (the nightly clean-up drops them). */
async function mutedRows(userId: string): Promise<MutedRow[]> {
  const mutes = await mutesOf(db(), userId);
  const ids = (t: string) => mutes.filter((m) => m.resourceType === t).map((m) => m.resourceId);
  const [reps, eds] = await Promise.all([
    ids("repeater").length
      ? db()
          .select({ id: repeaters.id, name: repeaters.name })
          .from(repeaters)
          .where(inArray(repeaters.id, ids("repeater")))
      : Promise.resolve([]),
    ids("edge").length
      ? db()
          .select({ id: edges.id, name: edges.name })
          .from(edges)
          .where(inArray(edges.id, ids("edge")))
      : Promise.resolve([]),
  ]);
  return [
    ...eds.map((e) => ({ type: "edge" as const, id: e.id, name: e.name })),
    ...reps.map((r) => ({ type: "repeater" as const, id: r.id, name: r.name ?? "Repeater" })),
  ];
}
