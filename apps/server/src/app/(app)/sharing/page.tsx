import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/server/auth/session";

export const metadata: Metadata = { title: "Access Sharing" };

export default async function SharingPage() {
  await requireUser();
  return (
    <EmptyState
      eyebrow="Access Sharing"
      title="Share a Property"
      actions={
        <Button asChild variant="outline">
          <Link href="/">Back to Equipment →</Link>
        </Button>
      }
    >
      <p>
        Invite people to a Property and choose whether they can view telemetry or also change settings and
        send CLI commands to its repeaters. Sharing arrives with Properties in a later release.
      </p>
    </EmptyState>
  );
}
