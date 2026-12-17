import { edges, radios, repeaters } from "@atalaya/db";
import { and, count, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";

export const metadata: Metadata = { title: "Equipment" };

export default async function EquipmentPage() {
  const user = await requireUser();
  const [[e], [r], [rp]] = await Promise.all([
    db().select({ n: count() }).from(edges).where(eq(edges.ownerId, user.id)),
    db()
      .select({ n: count() })
      .from(radios)
      .where(and(eq(radios.ownerId, user.id), eq(radios.status, "active"))),
    db().select({ n: count() }).from(repeaters).where(eq(repeaters.ownerId, user.id)),
  ]);
  const hasRadio = (r?.n ?? 0) > 0;
  const hasEdge = (e?.n ?? 0) > 0;

  if ((rp?.n ?? 0) === 0) {
    return (
      <EmptyState
        eyebrow="Equipment"
        title={hasRadio ? "No repeaters yet" : "Connect a radio first"}
        actions={
          <Button asChild variant={hasRadio ? "outline" : "default"}>
            <Link href="/edges">{hasRadio ? "View connected radios →" : "Connect a radio →"}</Link>
          </Button>
        }
      >
        {hasRadio ? (
          <p>
            Your radios are connected. Adding repeaters through them, with telemetry, settings and a remote
            CLI, arrives with the MeshCore driver in the next release.
          </p>
        ) : (
          <p>
            Atalaya reaches your repeaters over LoRa through a companion radio. Run the edge client next to
            it,
            {hasEdge ? " add the radio on the edge's page," : " connect it to this server,"} and the repeaters
            it hears can be managed here.
          </p>
        )}
      </EmptyState>
    );
  }

  return (
    <EmptyState eyebrow="Equipment" title="Repeaters">
      <p>
        {rp?.n} repeaters. The repeater list and telemetry arrive with the MeshCore driver in the next
        release.
      </p>
    </EmptyState>
  );
}
