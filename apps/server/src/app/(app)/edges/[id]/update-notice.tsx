import type { ReactNode } from "react";
import { ActionButton } from "@/components/action-button";
import { TimeAgo } from "@/components/time-ago";
import { Alert } from "@/components/ui/alert";
import type { UpdateNotice as Notice } from "@/lib/firmware-update";
import { updateDeviceAction } from "../device-actions";

/** Newer firmware for a device, an update under way, and how the last one went. */
export function UpdateNotice({
  notice,
  radio,
  disabled,
}: {
  notice: Notice;
  radio: { id: string; name: string };
  disabled: boolean;
}) {
  if (notice.state === "installing")
    return (
      <Alert variant="info">
        <strong>Installing {notice.to ?? "new firmware"}.</strong> The device is offline for about two minutes
        meanwhile, sometimes a few. Leave it powered on.
      </Alert>
    );
  if (notice.state === "updated")
    return (
      <Alert variant="success">
        <strong>The device now runs {notice.firmware}.</strong> Updated <TimeAgo date={notice.at} />.
      </Alert>
    );
  if (notice.state === "failed")
    return (
      <Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-3">
        <span className="min-w-60 flex-1 [overflow-wrap:anywhere]">
          <strong>The update{notice.to ? ` to ${notice.to}` : ""} did not work.</strong> {notice.error}
        </span>
        {notice.retry ? (
          <Update radio={radio} disabled={disabled}>
            Try again
          </Update>
        ) : null}
      </Alert>
    );
  return (
    <Alert variant="info" className="flex flex-wrap items-center justify-between gap-3">
      <span className="min-w-60 flex-1">
        <strong>Firmware {notice.version} is available.</strong>{" "}
        {notice.how === "cable" ? (
          "This version can only be installed with a cable."
        ) : notice.how === "console" ? (
          <>
            The device lets Atalaya only read it. Install it in the device&apos;s own console:{" "}
            <code>ota update</code>
          </>
        ) : (
          "The device downloads and installs it by itself. Its settings stay."
        )}
      </span>
      {notice.how === "here" ? (
        <Update radio={radio} disabled={disabled}>
          Update now
        </Update>
      ) : null}
    </Alert>
  );
}

function Update({
  radio,
  disabled,
  children,
}: {
  radio: { id: string; name: string };
  disabled: boolean;
  children: ReactNode;
}) {
  return (
    <ActionButton
      action={updateDeviceAction}
      fields={{ radioId: radio.id }}
      disabled={disabled}
      confirm={`Update the firmware of ${radio.name} now? It is offline for about two minutes while it installs, and does not hear or publish anything meanwhile. An app connected to it has to connect again.`}
    >
      {children}
    </ActionButton>
  );
}
