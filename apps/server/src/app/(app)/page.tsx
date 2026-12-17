import { edges, radios, repeaters } from "@atalaya/db";
import { and, asc, count, eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { EmptyState } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { RepeaterWorkspace } from "./repeaters/workspace";

export const metadata: Metadata = { title: "Equipment" };

export default async function EquipmentPage() {
  const user = await requireUser();
  const [first] = await db()
    .select({ id: repeaters.id })
    .from(repeaters)
    .where(eq(repeaters.ownerId, user.id))
    .orderBy(asc(repeaters.name))
    .limit(1);
  if (first) redirect(`/repeaters/${first.id}`);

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
