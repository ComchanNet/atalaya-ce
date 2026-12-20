import type { Metadata } from "next";
import Link from "next/link";
import { Alert } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { describeUnsubscribe } from "@/server/notifications/service";
import { UnsubscribeForm } from "./unsubscribe-form";

export const metadata: Metadata = { title: "Stop notification emails" };

export default async function UnsubscribePage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token = "" } = await searchParams;
  const target = describeUnsubscribe(token);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-2xl tracking-[-0.01em]">Stop notification emails</CardTitle>
        {target ? (
          <CardDescription>
            Stop emails for “{target.label}”? Your other notifications stay as they are.
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="grid gap-4">
        {target ? (
          <UnsubscribeForm token={token} label={target.label} />
        ) : (
          <>
            <Alert variant="destructive">
              This link is not valid. You can change which emails you get in your notification settings.
            </Alert>
            <Link
              href="/settings/notifications"
              className="text-center text-[13px] font-medium text-primary-strong hover:text-link-hover"
            >
              Notification settings
            </Link>
          </>
        )}
      </CardContent>
    </Card>
  );
}
