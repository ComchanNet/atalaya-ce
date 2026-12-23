import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { themeOf } from "@/server/theme";
import { timeZoneOf, zoneOptions } from "@/server/time-zone";
import { unitsOf } from "@/server/unit-system";
import { DEFAULT_LOCALE, digitsIn, LOCALES, localeFrom } from "@/lib/locale";
import { localeOf } from "@/server/locale";
import { LocalePicker } from "./locale-picker";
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
  const [theme, units, timeZone, locale, h] = await Promise.all([
    themeOf(db(), user.id),
    unitsOf(db(), user.id),
    timeZoneOf(db(), user.id),
    localeOf(db(), user.id),
    headers(),
  ]);

  const now = new Date();
  const sample = (l: string) =>
    [
      new Intl.DateTimeFormat(l, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: timeZone ?? "UTC",
      }).format(now),
      digitsIn(l)(1234.5, 1),
    ].join(" · ");
  const names = new Intl.DisplayNames("en", { type: "language" });
  const offered: string[] = [...LOCALES];
  if (locale && !offered.includes(locale)) offered.push(locale);
  const options = offered.map((l) => ({ value: l, label: `${names.of(l)} · ${sample(l)}` }));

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
          <CardTitle>Time zone and formats</CardTitle>
          <CardDescription>
            The clock times are shown on, and written in when you export a CSV, and how dates and numbers are
            written. Automatic follows the browser you are using. Emails use UTC and British dates unless you
            choose here.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <TimeZonePicker current={timeZone} options={zoneOptions(timeZone)} />
          <LocalePicker
            current={locale}
            detected={sample(localeFrom(h.get("accept-language")) ?? DEFAULT_LOCALE)}
            options={options}
          />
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
