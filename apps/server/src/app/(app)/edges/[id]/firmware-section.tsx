import type { radios } from "@atalaya/db";
import type { RadioInfo } from "@atalaya/protocol";
import { TimeAgo } from "@/components/time-ago";
import { Alert } from "@/components/ui/alert";
import { PHASE_LABEL, type InstallNotice } from "@/lib/firmware-install";
import { cn } from "@/lib/utils";
import { db } from "@/server/db";
import { redis } from "@/server/redis";
import { lastBoard, newerOfficial } from "@/server/services/firmware";
import { FirmwareDialog } from "./firmware-dialog";

/** The firmware of a radio attached over USB: what it runs, another one to install, and how that goes. */
export async function FirmwareSection({
  radio,
  install,
  able,
  online,
}: {
  radio: typeof radios.$inferSelect;
  install: InstallNotice | null;
  /** Its edge can install firmware on it. */
  able: boolean;
  /** The edge is online. The radio itself may well not answer: new firmware can be what it needs. */
  online: boolean;
}) {
  if (!able && !install) return null;
  const info = radio.selfInfo as RadioInfo | null;
  const [board, newer] = able
    ? await Promise.all([lastBoard(db(), radio.id), newerOfficial(redis(), info)])
    : [null, null];
  return (
    <section aria-label="Firmware" className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-base font-semibold">Firmware</h3>
          {able ? (
            <p className="text-[13px] text-muted-foreground">
              {info?.firmware ? `Runs ${info.firmware}.` : "Its version is not known."}
              {newer ? ` MeshCore ${newer} is out.` : ""}
            </p>
          ) : null}
        </div>
        {able ? (
          <FirmwareDialog
            radio={{ id: radio.id, name: radio.name, model: info?.model ?? null, board }}
            disabled={!online || install?.state === "installing"}
          />
        ) : null}
      </div>
      {install ? <Notice notice={install} /> : null}
    </section>
  );
}

function Notice({ notice }: { notice: InstallNotice }) {
  if (notice.state === "installing")
    return (
      <Alert variant="info" className="grid gap-2">
        <span className="[overflow-wrap:anywhere]">
          <strong>{PHASE_LABEL[notice.phase]}…</strong> {notice.name}. Leave the radio plugged in, and the
          edge running.
        </span>
        <span
          role="progressbar"
          aria-label={PHASE_LABEL[notice.phase]}
          className="h-1.5 w-full overflow-hidden rounded-full bg-info-line"
          {...(notice.percent === null
            ? {}
            : { "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": notice.percent })}
        >
          <span
            className={cn(
              "block h-full rounded-full bg-info-fg transition-[width]",
              notice.percent === null && "w-1/4 animate-pulse",
            )}
            {...(notice.percent === null ? {} : { style: { width: `${notice.percent}%` } })}
          />
        </span>
      </Alert>
    );
  if (notice.state === "installed")
    return (
      <Alert variant="success">
        <strong>The radio now runs {notice.firmware}.</strong> Installed <TimeAgo date={notice.at} />.
        {notice.address
          ? ` Its edge talks to it over Wi-Fi now, at ${notice.address}. The cable only powers it.`
          : ""}
      </Alert>
    );
  if (notice.state === "unreached")
    return (
      <Alert variant="destructive" className="[overflow-wrap:anywhere]">
        {notice.error} The edge keeps trying. If the address is wrong or has changed, change the connection
        below.
      </Alert>
    );
  return (
    <Alert variant="destructive" className="[overflow-wrap:anywhere]">
      <strong>{notice.name} was not installed.</strong> {notice.error}
    </Alert>
  );
}
