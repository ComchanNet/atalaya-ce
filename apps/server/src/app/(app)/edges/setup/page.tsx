import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { env } from "@/env";
import { problemText } from "@/lib/device-setup";
import { actionCtx } from "@/server/action-context";
import { isUserError } from "@/server/dal";
import { observerChoices, offeredFirmware, reusableEdges } from "@/server/services/device-setup";
import { SetupWizard } from "./setup-wizard";

export const metadata: Metadata = { title: "Set up a device" };

export default async function SetUpDevicePage() {
  const ctx = await actionCtx();
  const url = env().ATALAYA_PUBLIC_URL;
  // The firmware takes only encrypted addresses. A simulated device, in development, takes any.
  const unfit = !url.startsWith("https://") && !env().ATALAYA_DEV_RADIOS;
  const [firmware, edges, choices] = await Promise.all([
    offeredFirmware(ctx.redis).then(
      (offered) => ({ offered, error: null }),
      (error: unknown) => {
        if (!isUserError(error)) throw error;
        return { offered: [], error: error.message };
      },
    ),
    reusableEdges(ctx),
    observerChoices(ctx),
  ]);
  const https = problemText({ kind: "no-https", url });
  return (
    <div className="grid max-w-5xl grid-cols-[minmax(0,1fr)] gap-5">
      <PageHeader
        crumb={
          <>
            <Link href="/edges" className="hover:text-foreground">
              Connected radios
            </Link>{" "}
            / Set up a device
          </>
        }
        title="Set up a device"
        description="Installs the Atalaya edge on a radio plugged into this computer, and connects it to your account."
      />
      {unfit ? (
        <Alert variant="warning">
          <strong className="block">{https.title}</strong>
          {https.text}
        </Alert>
      ) : firmware.offered.length === 0 ? (
        <Alert variant="warning">
          {firmware.error ?? "No firmware with the Atalaya edge has been released yet."}
        </Alert>
      ) : (
        <SetupWizard offered={firmware.offered} serverUrl={url} edges={edges} choices={choices} />
      )}
    </div>
  );
}
