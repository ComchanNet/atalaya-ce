import { capabilitiesOf, roleLabel } from "@atalaya/auth-policy";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { PageHeader } from "@/components/page-header";
import { SharingPanel } from "@/components/sharing/sharing-panel";
import { HealthBadge, RepeaterStatusBadge } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TimeAgo } from "@/components/time-ago";
import { batteryPercent, LOW_BATTERY_PERCENT } from "@/lib/battery";
import { cn } from "@/lib/utils";
import { actionCtx } from "@/server/action-context";
import { NotFoundError } from "@/server/dal";
import { propertyDetail } from "@/server/services/properties";
import { healthOf, latestTelemetry, type Health } from "@/server/services/telemetry";
import { deletePropertyAction } from "../actions";
import { PropertyForm } from "../property-form";

export const metadata: Metadata = { title: "Property" };

export default async function PropertyPage({ params }: { params: Promise<{ id: string }> }) {
  const [{ id }, ctx] = await Promise.all([params, actionCtx()]);
  if (!/^[0-9a-f-]{36}$/.test(id)) notFound();
  const detail = await propertyDetail(ctx, id).catch((e: unknown) => {
    if (e instanceof NotFoundError) return null;
    throw e;
  });
  if (!detail) notFound();
  const { property, role, ownerName, repeaters } = detail;
  const caps = capabilitiesOf(role);
  const latest = await latestTelemetry(
    ctx.db,
    repeaters.map((r) => r.id),
  );
  const rows = repeaters.map((r) => {
    const t = latest.get(r.id);
    const pct = batteryPercent(t?.lastOk?.batteryMv, r.battery);
    return {
      ...r,
      health: healthOf(t?.lastOk?.collectedAt, r.telemetryIntervalMin),
      batteryPct: pct,
      low: pct !== null && pct < LOW_BATTERY_PERCENT,
      noise: t?.lastOk?.noiseFloor ?? null,
    };
  });
  const count = (h: Health) => rows.filter((r) => r.health === h).length;
  const lowBattery = rows.filter((r) => r.low);

  return (
    <div className="grid max-w-4xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/properties" className="text-primary-strong underline hover:no-underline">
              Properties
            </Link>{" "}
            / {property.name}
          </>
        }
        title={property.name}
        badge={
          <Badge variant={role === "owner" ? "primary" : "default"} dot={false}>
            {role === "owner" ? "Owner" : `${roleLabel[role]} · shared by ${ownerName}`}
          </Badge>
        }
        description={[property.location, property.description].filter(Boolean).join(" · ") || undefined}
      />

      {rows.length ? (
        <section aria-label="Health" className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
          {(
            [
              ["Online", count("online"), "heard within two collections", "text-success-fg"],
              ["Stale", count("stale"), "missed collections today", "text-warning-fg"],
              ["Offline", count("offline"), "unheard for a day or more", "text-destructive-fg"],
              [
                "Low battery",
                lowBattery.length,
                lowBattery.length
                  ? lowBattery.map((r) => r.name).join(", ")
                  : `none under ${LOW_BATTERY_PERCENT}%`,
                "text-destructive-fg",
              ],
            ] as const
          ).map(([label, n, sub, tone]) => (
            <div key={label} className="rounded-[18px] border border-border bg-card px-4 py-3.5">
              <div className="text-xs text-muted-foreground">{label}</div>
              <div className={cn("mt-1 font-display text-[26px] font-semibold leading-none", n ? tone : "")}>
                {n}
              </div>
              <div className="mt-1.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{sub}</div>
            </div>
          ))}
        </section>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-[17px]">Repeaters</CardTitle>
          <CardDescription>
            {role === "owner"
              ? "Add a repeater from its page: Sharing → Property, or pick this property when adding it."
              : `Your ${roleLabel[role]} role applies to every repeater here.`}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {repeaters.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">No repeaters in this property yet.</p>
          ) : (
            <ul className="divide-y divide-border-soft rounded-xl border border-border">
              {rows.map((r) => (
                <li key={r.id}>
                  <Link
                    href={`/repeaters/${r.id}`}
                    className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-surface"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{r.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {r.firmwareVersion ? `v${r.firmwareVersion} · ` : ""}heard{" "}
                        <TimeAgo date={r.lastSeenAt} />
                        {r.batteryPct !== null ? (
                          <span className={cn(r.low && "font-semibold text-destructive-fg")}>
                            {" "}
                            · battery {r.batteryPct}%
                          </span>
                        ) : null}
                        {r.noise !== null ? ` · noise ${r.noise} dBm` : ""}
                      </span>
                    </span>
                    {(r.status === "ready" || r.status === "partial") && r.health !== "unknown" ? (
                      <HealthBadge health={r.health} />
                    ) : (
                      <RepeaterStatusBadge status={r.status} />
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {caps.has("grants:manage") ? (
        <SharingPanel
          ctx={ctx}
          resource={{ type: "property", id: property.id }}
          description={`Everyone listed here reaches every repeater in ${property.name}, now and later.`}
        />
      ) : null}

      {caps.has("property:edit") ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-[17px]">Details</CardTitle>
          </CardHeader>
          <CardContent>
            <PropertyForm propertyId={property.id} values={property} />
          </CardContent>
        </Card>
      ) : null}

      {caps.has("property:delete") ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[20px] border border-border px-5 py-4">
          <p className="text-[13px] text-muted-foreground">
            Deleting removes the property and everyone&apos;s access through it. Its repeaters stay, outside
            any property.
          </p>
          <ActionButton
            action={deletePropertyAction}
            fields={{ propertyId: property.id }}
            variant="destructive-outline"
            confirm={`Delete ${property.name}? People it was shared with lose access to its repeaters.`}
          >
            Delete property
          </ActionButton>
        </div>
      ) : null}
    </div>
  );
}
