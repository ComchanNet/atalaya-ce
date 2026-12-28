import type { TransportConfig } from "@atalaya/protocol";

/** How an edge reaches a radio, in a word. */
export const TRANSPORT_NAMES: Record<TransportConfig["kind"], string> = {
  usb: "USB",
  tcp: "TCP",
  simulated: "Simulated",
  onboard: "Built in",
};

/** How an edge reaches a radio, and where. */
export function transportLabel(t: TransportConfig): string {
  const name = TRANSPORT_NAMES[t.kind];
  if (t.kind === "usb") return `${name} · ${t.path}`;
  if (t.kind === "tcp") return `${name} · ${t.host}:${t.port}`;
  if (t.kind === "simulated") return `${name} · ${t.seed}`;
  return name;
}
