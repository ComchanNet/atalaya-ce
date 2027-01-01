import { OBSERVER_SERVICES, serviceAudience } from "@atalaya/driver-meshcore";
import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { redis } from "@/server/redis";
import { isService, listBrokers } from "@/server/services/brokers";
import { deleteBrokerAction } from "./actions";
import { BrokerForm } from "./broker-form";

export const metadata: Metadata = { title: "MQTT brokers" };

const AUTH_LABEL = {
  none: "No login",
  password: "Username and password",
  token: "MeshCore auth token",
} as const;

export default async function BrokersPage() {
  const user = await requireUser();
  const list = await listBrokers({ db: db(), redis: redis(), userId: user.id });

  // One only a MeshCore device can publish to is picked on that device's own page.
  const services = OBSERVER_SERVICES.filter((s) => !s.deviceOnly && !list.some((b) => isService(b, s)))
    .map((s) => ({
      name: s.name,
      url: s.url,
      auth: s.auth,
      audience: serviceAudience(s) ?? "",
      login: s.login,
    }))
    .toSorted((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <Link href="/settings" className="hover:text-foreground">
            Settings
          </Link>
        }
        title="MQTT brokers"
      />
      <p className="text-sm text-muted-foreground">
        A radio set up as an observer publishes every packet it hears to these brokers, in the format MeshCore
        observers use, for services such as CoreScope to map the mesh. Choose the brokers for each radio on
        its edge&apos;s page.
      </p>

      {list.map((b) => (
        <Card key={b.id}>
          <CardHeader>
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle>{b.name}</CardTitle>
              <Badge>{AUTH_LABEL[b.auth]}</Badge>
            </div>
            <CardDescription className="break-all font-mono text-xs">{b.url}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4">
            <p className="text-[13px] text-muted-foreground">
              {b.radios.length ? (
                <>
                  Used by{" "}
                  {b.radios.map((r, i) => (
                    <span key={r.id}>
                      {i ? ", " : ""}
                      <Link
                        href={`/edges/${r.edgeId}`}
                        className="text-foreground underline-offset-2 hover:underline"
                      >
                        {r.name}
                      </Link>
                    </span>
                  ))}
                  .
                </>
              ) : (
                "No radio publishes to it yet."
              )}
            </p>
            <details className="group rounded-[12px] border border-border-soft px-4 py-3">
              <summary className="cursor-pointer text-[13px] font-medium">Change</summary>
              <div className="pt-4">
                <BrokerForm broker={b} />
              </div>
            </details>
            <ActionButton
              action={deleteBrokerAction}
              fields={{ brokerId: b.id }}
              variant="destructive-outline"
              confirm={`Remove ${b.name}? ${
                b.radios.length
                  ? `${b.radios.map((r) => r.name).join(", ")} ${b.radios.length === 1 ? "stops" : "stop"} publishing to it.`
                  : "No radio publishes to it."
              }`}
            >
              Remove
            </ActionButton>
          </CardContent>
        </Card>
      ))}

      <Card>
        <CardHeader>
          <CardTitle>Add a broker</CardTitle>
          <CardDescription>
            Only you see your brokers and choose which of your radios use them.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <BrokerForm services={services} />
        </CardContent>
      </Card>
    </div>
  );
}
