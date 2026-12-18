import { roleLabel } from "@atalaya/auth-policy";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { EmptyState, PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { actionCtx } from "@/server/action-context";
import { sharingOverview } from "@/server/services/sharing";
import { removeGrantAction } from "./actions";

export const metadata: Metadata = { title: "Access Sharing" };

const hrefOf = (r: { resourceType: "property" | "repeater"; resourceId: string }) =>
  r.resourceType === "property"
    ? (`/properties/${r.resourceId}` as const)
    : (`/repeaters/${r.resourceId}` as const);

export default async function SharingPage() {
  const ctx = await actionCtx();
  const { byMe, withMe, ownsProperties } = await sharingOverview(ctx);

  if (byMe.length === 0 && withMe.length === 0) {
    return (
      <EmptyState
        eyebrow="Access Sharing"
        title="Share a Property"
        actions={
          <Button asChild>
            <Link href="/properties">
              {ownsProperties ? "Open your properties →" : "Create a property →"}
            </Link>
          </Button>
        }
      >
        <p>
          Invite people to a Property and choose whether they can view telemetry or also change settings and
          send CLI commands to its repeaters. You can also share a single repeater from its Sharing tab.
        </p>
      </EmptyState>
    );
  }

  return (
    <div className="grid max-w-4xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        eyebrow="Access Sharing"
        title="Who can reach what"
        description="Manage sharing on each property or repeater. Owners always keep full access."
        actions={
          <Button asChild variant="outline">
            <Link href="/properties">Properties</Link>
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-[17px]">Shared by you</CardTitle>
          <CardDescription>Your properties and repeaters that other people can reach.</CardDescription>
        </CardHeader>
        <CardContent>
          {byMe.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">You have not shared anything yet.</p>
          ) : (
            <ul className="divide-y divide-border-soft rounded-xl border border-border">
              {byMe.map((r) => (
                <li key={r.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
                  <span className="min-w-0 flex-1">
                    <Link
                      href={hrefOf({ resourceType: r.type, resourceId: r.id })}
                      className="font-semibold text-primary-strong hover:underline"
                    >
                      {r.name}
                    </Link>
                    <span className="text-xs text-muted-foreground">
                      {" "}
                      · {r.type === "property" ? "Property" : "Repeater"}
                    </span>
                    <span className="mt-1 flex flex-wrap gap-1.5">
                      {r.people.map((p) => (
                        <Badge key={p.id} dot={false}>
                          {p.name} · {roleLabel[p.role]}
                        </Badge>
                      ))}
                    </span>
                  </span>
                  <Button asChild variant="outline" size="sm">
                    <Link
                      href={r.type === "property" ? `/properties/${r.id}` : `/repeaters/${r.id}?tab=sharing`}
                    >
                      Manage
                    </Link>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-[17px]">Shared with you</CardTitle>
          <CardDescription>What other people have given you access to.</CardDescription>
        </CardHeader>
        <CardContent>
          {withMe.length === 0 ? (
            <p className="text-[13px] text-muted-foreground">Nothing has been shared with you.</p>
          ) : (
            <ul className="divide-y divide-border-soft rounded-xl border border-border">
              {withMe.map((g) => (
                <li key={g.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <span className="min-w-0 flex-1">
                    <Link href={hrefOf(g)} className="font-semibold text-primary-strong hover:underline">
                      {g.name}
                    </Link>
                    <span className="block text-xs text-muted-foreground">
                      {g.resourceType === "property" ? "Property" : "Repeater"} · shared by {g.ownerName}
                    </span>
                  </span>
                  <Badge dot={false}>{roleLabel[g.role]}</Badge>
                  <ActionButton
                    action={removeGrantAction}
                    fields={{ grantId: g.id }}
                    variant="ghost"
                    confirm={`Leave ${g.name}? You lose access until someone shares it again.`}
                  >
                    Leave
                  </ActionButton>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
