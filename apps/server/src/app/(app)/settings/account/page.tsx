import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { themeOf } from "@/server/theme";
import { timeZoneOf, zoneOptions } from "@/server/time-zone";
import { unitsOf } from "@/server/unit-system";
import { ThemePicker } from "./theme-picker";
import { TimeZonePicker } from "./time-zone-picker";
import { UnitsPicker } from "./units-picker";

export const metadata: Metadata = { title: "Profile & account" };

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  );
}

export default async function AccountPage() {
  const user = await requireUser();
  const [theme, units, timeZone] = await Promise.all([
    themeOf(db(), user.id),
    unitsOf(db(), user.id),
    timeZoneOf(db(), user.id),
  ]);

  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <Link href="/settings" className="hover:text-foreground">
            Settings
          </Link>
        }
        title="Profile & account"
      />

      <Card>
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
          <CardDescription>
            Choose how Atalaya looks to you. It follows your account to every device.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ThemePicker current={theme} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Units</CardTitle>
          <CardDescription>
            How measurements such as temperature are shown to you. Radio values (dBm, volts) are the same in
            both.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <UnitsPicker current={units} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Time zone</CardTitle>
          <CardDescription>
            The clock times are shown on, and written in when you export a CSV. Automatic uses the time zone
            of the browser you are using.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <TimeZonePicker current={timeZone} options={zoneOptions(timeZone)} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>A site admin manages names and email addresses.</CardDescription>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-4 sm:grid-cols-3">
            <Field label="Name" value={user.name} />
            <Field label="Username" value={user.username ? `@${user.username}` : "—"} />
            <Field label="Email" value={<span className="break-all">{user.email}</span>} />
          </dl>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-wrap items-center justify-between gap-3">
          <div className="grid gap-1">
            <CardTitle>Password</CardTitle>
            <CardDescription>Change the password you sign in with.</CardDescription>
          </div>
          <Button asChild variant="outline" size="sm">
            <Link href="/change-password">Change password</Link>
          </Button>
        </CardHeader>
      </Card>
    </div>
  );
}
