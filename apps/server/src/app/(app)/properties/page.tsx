import { roleLabel } from "@atalaya/auth-policy";
import { repeaters } from "@atalaya/db";
import { count, inArray } from "drizzle-orm";
import { ChevronRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { accessibleProperties } from "@/server/dal";
import { db } from "@/server/db";
import { PropertyForm } from "./property-form";

export const metadata: Metadata = { title: "Properties" };

export default async function PropertiesPage() {
  const user = await requireUser();
  const list = await accessibleProperties(db(), user.id);
  const counts = list.length
    ? await db()
        .select({ propertyId: repeaters.propertyId, n: count() })
        .from(repeaters)
        .where(
          inArray(
            repeaters.propertyId,
            list.map((p) => p.id),
          ),
        )
        .groupBy(repeaters.propertyId)
    : [];
  const countOf = new Map(counts.map((c) => [c.propertyId, c.n]));

  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/settings" className="text-primary-strong underline hover:no-underline">
              Settings
            </Link>{" "}
            / Properties
          </>
        }
        title="Properties"
        description="Group repeaters by site or customer, then share a whole property at once."
      />
      {list.length ? (
        <Card className="overflow-hidden">
          {list.map((p) => (
            <Link
              key={p.id}
              href={`/properties/${p.id}`}
              className="flex items-center gap-4 border-b border-border-soft px-5 py-4 last:border-0 hover:bg-surface"
            >
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="font-display text-base font-semibold">{p.name}</span>
                <span className="text-[13px] [overflow-wrap:anywhere] text-muted-foreground">
                  {[
                    `${countOf.get(p.id) ?? 0} repeater${countOf.get(p.id) === 1 ? "" : "s"}`,
                    p.location,
                    p.ownerId === user.id ? null : `shared by ${p.ownerName}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <Badge variant={p.role === "owner" ? "primary" : "default"} dot={false}>
                {roleLabel[p.role]}
              </Badge>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            </Link>
          ))}
        </Card>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>New property</CardTitle>
          <CardDescription>
            You own the properties you create. Add repeaters to them from each repeater.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <PropertyForm />
        </CardContent>
      </Card>
    </div>
  );
}
