import { capabilitiesOf, roleLabel } from "@atalaya/auth-policy";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { PageHeader } from "@/components/page-header";
import { SharingPanel } from "@/components/sharing/sharing-panel";
import { RepeaterStatusBadge } from "@/components/status-badges";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { timeAgo } from "@/lib/format";
import { actionCtx } from "@/server/action-context";
import { NotFoundError } from "@/server/dal";
import { propertyDetail } from "@/server/services/properties";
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

  return (
    <div className="grid max-w-4xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/properties" className="text-primary-strong hover:underline">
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
              {repeaters.map((r) => (
                <li key={r.id}>
                  <Link
                    href={`/repeaters/${r.id}`}
                    className="flex flex-wrap items-center gap-3 px-4 py-3 hover:bg-surface"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold">{r.name}</span>
                      <span className="block text-xs text-muted-foreground">
                        {r.firmwareVersion ? `v${r.firmwareVersion} · ` : ""}heard {timeAgo(r.lastSeenAt)}
                      </span>
                    </span>
                    <RepeaterStatusBadge status={r.status} />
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
