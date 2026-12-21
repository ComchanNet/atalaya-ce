import { edges, radios } from "@atalaya/db";
import { and, count, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/server/auth/session";
import { accessibleRepeaters } from "@/server/dal";
import { db } from "@/server/db";
import { RepeaterWorkspace } from "./repeaters/workspace";

export const metadata: Metadata = { title: "Equipment" };

export default async function EquipmentPage() {
  const user = await requireUser();
  // Owned or shared with the user: the list is in the middle column, waiting for a pick.
  const [first] = await accessibleRepeaters(db(), user.id);
  if (first) {
    return (
      <RepeaterWorkspace>
        <div className="rounded-[20px] border border-dashed border-primary-dash px-8 py-16 text-center text-muted-foreground">
          <h1 className="mb-1.5 font-display text-[22px] font-semibold text-foreground">Pick a repeater</h1>
          Its telemetry, settings, paths and history open here.
        </div>
      </RepeaterWorkspace>
    );
  }

  const [[e], [r]] = await Promise.all([
    db().select({ n: count() }).from(edges).where(eq(edges.ownerId, user.id)),
    db()
      .select({ n: count() })
      .from(radios)
      .where(and(eq(radios.ownerId, user.id), eq(radios.status, "active"))),
  ]);
  const hasRadio = (r?.n ?? 0) > 0;
  const hasEdge = (e?.n ?? 0) > 0;

  const empty = (
    <EmptyState
      eyebrow="Equipment"
      title={hasRadio ? "No repeaters yet" : "Connect a radio first"}
      actions={
        hasRadio ? undefined : (
          <Button asChild>
            <Link href="/edges">Connect a radio →</Link>
          </Button>
        )
      }
    >
      {hasRadio ? (
        <p>
          Add a repeater with the + button. Pick one your radio has heard, or paste its public key, and log in
          once with its admin password. Atalaya then reads its settings.
        </p>
      ) : (
        <p>
          Atalaya reaches your repeaters over LoRa through a companion radio. Run the edge client next to it,
          {hasEdge ? " add the radio on the edge's page," : " connect it to this server,"} and the repeaters
          it hears can be managed here.
        </p>
      )}
    </EmptyState>
  );
  return hasRadio ? <RepeaterWorkspace>{empty}</RepeaterWorkspace> : empty;
}
