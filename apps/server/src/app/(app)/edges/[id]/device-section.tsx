import { commands, type radios } from "@atalaya/db";
import type { ConfigFieldDescriptor } from "@atalaya/driver-core";
import type { EdgeDevice, RadioInfo } from "@atalaya/protocol";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { ReactNode } from "react";
import { ActionButton } from "@/components/action-button";
import { ChangeSetPanel } from "@/components/config-change";
import { TimeAgo } from "@/components/time-ago";
import { Alert } from "@/components/ui/alert";
import type { Digits } from "@/lib/locale";
import { requireUser } from "@/server/auth/session";
import { db } from "@/server/db";
import { definitions } from "@/server/drivers";
import { viewerDigits } from "@/server/locale";
import { redis } from "@/server/redis";
import {
  deviceChangeOf,
  deviceCliLog,
  deviceConfigOf,
  deviceStatusOf,
  deviceUpdate,
  isApplying,
  lastReadError,
  lastRestart,
  radioPlan,
  waitingForRestart,
} from "@/server/services/radio-device";
import { viewerTimeFormat } from "@/server/time-zone";
import { CliConsole } from "../../repeaters/[id]/cli-console";
import { SettingsForm, type FieldView } from "../../repeaters/[id]/settings-form";
import { checkDeviceAction, readDeviceAction, restartDeviceAction } from "../device-actions";
import { UpdateNotice } from "./update-notice";

const TIME: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", second: "2-digit" };

/** A radio managed as itself (services/radio-device.ts): its status, settings, a console and a restart. */
export async function DeviceSection({
  radio,
  device,
  online,
  observer,
}: {
  radio: typeof radios.$inferSelect;
  /** What the edge says of the device it runs on. Null: the radio is attached to a computer's edge. */
  device: EdgeDevice | null;
  online: boolean;
  /** Which MQTT brokers it publishes to, on a tab of its own. */
  observer: ReactNode;
}) {
  const user = await requireUser();
  const plan = await radioPlan(db(), radio);
  if (!plan) return null;
  const [log, restartedAt, update, digits, timeFmt, running] = await Promise.all([
    deviceCliLog({ db: db(), redis: redis(), userId: user.id }, radio.id),
    lastRestart(db(), radio.id),
    deviceUpdate(db(), radio, device),
    viewerDigits(),
    viewerTimeFormat(TIME),
    db()
      .select({ kind: commands.kind })
      .from(commands)
      .where(
        and(
          eq(commands.radioId, radio.id),
          isNull(commands.targetPublicKey),
          inArray(commands.status, ["queued", "sent", "acked"]),
        ),
      ),
  ]);
  const known = deviceConfigOf(radio);
  const change = deviceChangeOf(radio);
  const status = deviceStatusOf(radio);
  const applying = isApplying(change);
  const readError = known ? null : await lastReadError(db(), radio.id);
  const reading = running.some((c) => c.kind === "config.read");
  const waiting = waitingForRestart(change, restartedAt, status);
  const fields = definitions.get(radio.technology).configFields(plan);
  const updating = update?.state === "installing";
  const disabled = !online || applying || updating;
  const checked = (radio.selfInfo as RadioInfo | null)?.update;
  // What is only written cannot say whether the firmware has it: it does if any of its group is there.
  const has = (f: ConfigFieldDescriptor) =>
    !f.writeOnly ||
    fields.some(
      (g) => g.group === f.group && !g.writeOnly && known?.config.fields[g.key]?.status !== "unsupported",
    );
  const cli = (
    <CliConsole
      target={{ radioId: radio.id }}
      name={radio.name}
      keyPrefix={(radio.selfPublicKey ?? "").slice(0, 8).toUpperCase()}
      log={log.map(({ at, ...l }) => ({ ...l, time: timeFmt.format(at) }))}
      {...(online ? {} : { disabled: "The device is offline" })}
    />
  );

  return (
    <section aria-label="Device" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-display text-base font-semibold">Device</h3>
        <div className="flex flex-wrap gap-2">
          <ActionButton
            action={checkDeviceAction}
            fields={{ radioId: radio.id }}
            disabled={!online || updating}
          >
            Check status
          </ActionButton>
          <ActionButton
            action={readDeviceAction}
            fields={{ radioId: radio.id }}
            disabled={disabled || reading}
          >
            {reading ? "Reading…" : known ? "Re-read settings" : "Read settings"}
          </ActionButton>
          <Restart radio={radio} disabled={disabled} />
        </div>
      </div>

      {update ? <UpdateNotice notice={update} radio={radio} disabled={disabled} /> : null}
      {status ? <Status status={status} digits={digits} /> : null}
      {checked && !update ? (
        <p className="text-xs text-muted-foreground">
          {checked.checkError ? (
            `The device could not look for newer firmware: ${checked.checkError}`
          ) : checked.checkedAt ? (
            <>
              Its firmware is up to date. Checked <TimeAgo date={new Date(checked.checkedAt)} />
            </>
          ) : (
            "The device has not looked for newer firmware yet."
          )}
        </p>
      ) : null}

      {waiting.length ? (
        <Alert variant="info" className="flex flex-wrap items-center justify-between gap-3">
          <span>
            {waiting.join(", ")} {waiting.length === 1 ? "takes" : "take"} effect after the device restarts.
          </span>
          <Restart radio={radio} disabled={disabled}>
            Restart now
          </Restart>
        </Alert>
      ) : null}
      {change && (change.status !== "applying" || applying) ? (
        <ChangeSetPanel set={change} fields={fields} />
      ) : null}

      {known ? (
        <SettingsForm
          target={{ radioId: radio.id }}
          name={radio.name}
          snapshotId={known.id}
          values={known.config.values}
          fields={fields.map((f) =>
            fieldView(f, has(f) ? known.config.fields[f.key] : { status: "unsupported" }),
          )}
          canWrite
          map={null}
          observer={observer}
          cli={cli}
          {...(!online
            ? { paused: "The device is offline. Settings are sent only while it is connected." }
            : applying
              ? { paused: "A change is being applied. Wait for it to finish." }
              : {})}
        />
      ) : (
        <>
          <p className="text-[13px] text-muted-foreground">
            {reading
              ? "Reading the device\u2019s settings…"
              : readError
                ? `Atalaya could not read this device\u2019s settings: ${readError}`
                : "Atalaya has not read this device\u2019s settings yet."}
          </p>
          {/* There are no tabs without settings, and the CLI may show why. */}
          {observer}
          {cli}
        </>
      )}
    </section>
  );
}

function fieldView(f: ConfigFieldDescriptor, read?: { status: string; detail?: string }): FieldView {
  const st = read?.status;
  return {
    ...f,
    readState: st === "unsupported" ? "unsupported" : f.writeOnly || st === "ok" ? "ok" : "missing",
    ...(st === "timeout" ? { readLabel: "No reply" } : st === "error" ? { readLabel: "Error" } : {}),
    ...(read?.detail ? { readDetail: read.detail } : {}),
  };
}

function Restart({
  radio,
  disabled,
  children = "Restart",
}: {
  radio: { id: string; name: string };
  disabled: boolean;
  children?: ReactNode;
}) {
  return (
    <ActionButton
      action={restartDeviceAction}
      fields={{ radioId: radio.id }}
      disabled={disabled}
      confirm={`Restart ${radio.name} now? It is offline for about half a minute, and an app connected to it has to connect again.`}
    >
      {children}
    </ActionButton>
  );
}

function Status({
  status,
  digits,
}: {
  status: { at: string; values: Record<string, unknown> };
  digits: Digits;
}) {
  const v = (key: string) => (typeof status.values[key] === "number" ? (status.values[key] as number) : null);
  const [battery, noise, rssi, snr, up] = ["batteryMv", "noiseFloor", "lastRssi", "lastSnr", "uptimeS"].map(
    v,
  );
  const [received, sent] = [v("packetsRecv"), v("packetsSent")];
  const cells = [
    ...(battery ? [["Battery", `${digits(battery / 1000, 2)} V`]] : []),
    ...(up != null ? [["Running for", duration(up)]] : []),
    ...(noise != null ? [["Noise floor", `${noise} dBm`]] : []),
    ...(rssi != null && snr != null ? [["Last packet", `${rssi} dBm · SNR ${digits(snr, 1)}`]] : []),
    ...(received != null && sent != null ? [["Packets", `${received} in · ${sent} out`]] : []),
  ];
  return (
    <div className="grid gap-1.5">
      <dl className="flex flex-wrap gap-x-6 gap-y-1.5 text-sm">
        {cells.map(([label, value]) => (
          <div key={label} className="flex gap-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">
        Asked <TimeAgo date={new Date(status.at)} />
      </p>
    </div>
  );
}

function duration(s: number): string {
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86_400)} d ${Math.floor((s % 86_400) / 3600)} h`;
}
