import type { StoredRoute, telemetrySamples } from "@atalaya/db";
import { batteryPercent, type BatteryType } from "@/lib/battery";
import type { ReactNode } from "react";
import { TimeAgo } from "@/components/time-ago";
import type { Digits } from "@/lib/locale";
import { statusOf } from "@/lib/repeater-status";
import { formatMeasure, type UnitSystem } from "@/lib/units";

type Sample = typeof telemetrySamples.$inferSelect;

/**
 * The repeater as its latest telemetry left it: battery, temperature, radio, queue and traffic,
 * under the board and firmware it runs.
 */
export function CurrentState({
  repeater: rep,
  radioName,
  sample,
  units,
  digits,
}: {
  repeater: {
    publicKey: string;
    board: string | null;
    firmwareVersion: string | null;
    status: string;
    lastSeenAt: Date | null;
    route: StoredRoute | null;
    battery: BatteryType;
  };
  radioName: string;
  /** The newest good telemetry sample, if any. */
  sample: Sample | null;
  units: UnitSystem;
  /** Writes numbers as the viewer's locale does. */
  digits: Digits;
}) {
  const none = { value: "—", sub: "no reading yet" };
  const read = (value: number | null | undefined, show: (v: number) => string, sub: ReactNode) =>
    sample && value !== null && value !== undefined ? { value: show(value), sub } : none;
  const charge = batteryPercent(sample?.batteryMv, rep.battery);
  const hops = hopsOf(rep.route);
  const stats: { label: string; value: ReactNode; sub: ReactNode }[] = [
    {
      label: "Battery",
      ...read(
        sample?.batteryMv,
        (mv) => `${digits(mv / 1000, 2)} V`,
        rep.battery === "none"
          ? "external power"
          : charge === null
            ? "charge unknown"
            : `about ${charge}% charge`,
      ),
    },
    {
      label: "Temperature",
      ...read(sample?.temperatureC, (c) => formatMeasure("temperature", c, units, 1, digits), "board sensor"),
    },
    { label: "Uptime", ...read(sample?.uptimeS, uptime, "since last reboot") },
    {
      label: "Last RSSI",
      ...read(
        sample?.lastRssi,
        (v) => `${v} dBm`,
        sample?.lastSnr === null || sample?.lastSnr === undefined
          ? "SNR unknown"
          : `SNR ${digits(sample.lastSnr, 1)} dB`,
      ),
    },
    {
      label: "Noise floor",
      ...read(
        sample?.noiseFloor,
        (v) => `${v} dBm`,
        sample ? (
          <>
            read <TimeAgo date={sample.collectedAt} />
          </>
        ) : null,
      ),
    },
    {
      label: "Hops",
      value: hops.value,
      sub: hops.sub ?? (hops.value === "0" ? `in range of ${radioName}` : `from ${radioName}`),
    },
    {
      label: "Queue",
      ...read(sample?.txQueueLen, String, sample?.txQueueLen === 1 ? "packet waiting" : "packets waiting"),
    },
    {
      label: "Packets",
      ...read(sample?.packetsRecv, (n) => digits(n, 0), "received in total"),
    },
    {
      label: "Last heard",
      value: <TimeAgo date={rep.lastSeenAt} />,
      sub: statusOf(rep.status).label.toLowerCase(),
    },
  ];

  return (
    <section
      aria-label="Current state"
      className="flex min-w-0 flex-[3_1_420px] flex-col gap-4 rounded-[20px] border border-border bg-card p-5"
    >
      <div className="flex flex-wrap items-center gap-3.5">
        <span className="grid size-[52px] shrink-0 place-items-center rounded-[14px] bg-primary-soft text-primary-strong">
          <BoardIcon board={rep.board} />
        </span>
        <div className="min-w-[180px] flex-1">
          <div className="font-semibold">
            {rep.board ?? "Board not read yet"}
            {rep.firmwareVersion ? ` · firmware v${rep.firmwareVersion}` : ""}
          </div>
          <div className="text-[13px] text-muted-foreground">
            Public key <span className="font-mono text-primary-strong">{rep.publicKey.slice(0, 8)}…</span> ·
            managed via {radioName}
          </div>
        </div>
        <span className="rounded-full border border-primary-line bg-primary-soft px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-primary-strong">
          Current state
        </span>
      </div>
      <dl className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-px overflow-hidden rounded-[14px] border border-border bg-border">
        {stats.map((s) => (
          <div key={s.label} className="bg-card px-3.5 py-3">
            <dt className="text-xs text-muted-foreground">{s.label}</dt>
            <dd className="font-display text-xl font-semibold tracking-[-0.01em]">{s.value}</dd>
            <dd className="text-xs text-muted-foreground">{s.sub}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** "12d 4h", or "5h" under a day. */
function uptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h` : h ? `${h}h` : `${Math.floor(seconds / 60)}m`;
}

/** Hops along the path the radio holds; a flood has no count. */
function hopsOf(route: StoredRoute | null): { value: string; sub?: string } {
  if (!route) return { value: "—", sub: "no path yet" };
  if (route.kind === "flood") return { value: "Flood", sub: "no direct path yet" };
  return { value: String(route.path.length / 2 / route.hashSize) };
}

/** A drawing of the board: RAK, Heltec, Seeed Xiao, or a generic board. */
function BoardIcon({ board }: { board: string | null }) {
  const name = board?.toLowerCase() ?? "";
  const common = {
    width: 32,
    height: 32,
    viewBox: "0 0 32 32",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (name.includes("heltec"))
    return (
      <svg {...common}>
        <rect x="3" y="9" width="26" height="14" rx="2" />
        <rect x="6" y="12" width="12" height="8" rx="1" fill="currentColor" fillOpacity="0.15" />
        <path d="M21.5 13h4M21.5 16h4M21.5 19h2.5" />
      </svg>
    );
  if (name.includes("xiao") || name.includes("seeed"))
    return (
      <svg {...common}>
        <rect x="9" y="8" width="14" height="19" rx="2" />
        <rect x="13" y="5" width="6" height="3" rx="1" />
        <rect x="12.5" y="14" width="7" height="7" rx="1" />
        <path d="M9 12H7M9 16H7M9 20H7M9 24H7M23 12h2M23 16h2M23 20h2M23 24h2" />
      </svg>
    );
  return (
    <svg {...common}>
      <rect x="5" y="7" width="22" height="18" rx="2" />
      <rect x="10" y="12" width="8" height="8" rx="1" />
      <circle cx="22.5" cy="11.5" r="1.6" />
      <path d="M8 25v2.5M12 25v2.5M16 25v2.5M20 25v2.5M24 25v2.5" />
    </svg>
  );
}
