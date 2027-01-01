// Local rules: what the server may ask this edge to open. They keep a compromised account from
// using the edge to reach arbitrary devices or probe the operator's network.
import { lookup } from "node:dns/promises";
import { realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { posix } from "node:path";
import type { TransportConfig } from "@atalaya/protocol";

export class RuleViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleViolation";
  }
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  if (isIP(ip) !== 4 || isIP(base ?? "") !== 4 || !Number.isInteger(bits) || bits < 0 || bits > 32)
    return false;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base!) & mask);
}

/** Parses ATALAYA_ALLOWED_TCP_HOSTS: host names, IP addresses and IPv4 CIDR ranges. Unset allows any. */
export function parseAllowedHosts(setting: string | undefined): string[] | null {
  if (!setting?.trim()) return null;
  return setting
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function addressAllowed(address: string, allowed: string[]): boolean {
  return allowed.some(
    (entry) => entry === address.toLowerCase() || (entry.includes("/") && inCidr(address, entry)),
  );
}

export async function checkTransport(
  transport: TransportConfig,
  allowedHosts: string[] | null,
  resolve: (host: string) => Promise<string[]> = resolveAll,
): Promise<void> {
  if (transport.kind === "simulated") return;
  if (transport.kind === "onboard")
    throw new RuleViolation("Only an edge that runs on a radio has a radio of its own.");
  if (transport.kind === "usb") {
    const normalized = posix.normalize(transport.path);
    if (normalized !== transport.path || !normalized.startsWith("/dev/"))
      throw new RuleViolation("Serial ports must be paths under /dev.");
    let real: string;
    try {
      real = await realpath(normalized);
    } catch {
      throw new RuleViolation(`${transport.path} does not exist on the edge.`);
    }
    if (!real.startsWith("/dev/") || !(await stat(real)).isCharacterDevice()) {
      throw new RuleViolation(`${transport.path} is not a serial device.`);
    }
    return;
  }
  if (!allowedHosts) return;
  if (await hostAllowed(transport.host, allowedHosts, resolve)) return;
  throw new RuleViolation(`${transport.host} is not in this edge's ATALAYA_ALLOWED_TCP_HOSTS.`);
}

const resolveAll = async (h: string) => (await lookup(h, { all: true })).map((a) => a.address);

/** A host is allowed when it is listed, or every address it resolves to is. */
async function hostAllowed(
  host: string,
  allowed: string[],
  resolve: (host: string) => Promise<string[]>,
): Promise<boolean> {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (addressAllowed(h, allowed)) return true;
  if (isIP(h)) return false;
  const addresses = await resolve(h).catch(() => []);
  return addresses.length > 0 && addresses.every((a) => addressAllowed(a, allowed));
}

/** An MQTT broker's address, checked against ATALAYA_ALLOWED_MQTT_HOSTS (unset allows any). */
export async function checkBroker(
  url: string,
  allowedHosts: string[] | null,
  resolve: (host: string) => Promise<string[]> = resolveAll,
): Promise<void> {
  if (!allowedHosts) return;
  const host = new URL(url).hostname;
  if (await hostAllowed(host, allowedHosts, resolve)) return;
  throw new RuleViolation(`${host} is not in this edge's ATALAYA_ALLOWED_MQTT_HOSTS.`);
}

/** Two transports that would open the same device or socket. */
export function sameEndpoint(a: TransportConfig, b: TransportConfig): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "usb" && b.kind === "usb") return a.path === b.path;
  if (a.kind === "tcp" && b.kind === "tcp")
    return a.host.toLowerCase() === b.host.toLowerCase() && a.port === b.port;
  return a.kind === "simulated" && b.kind === "simulated" && a.seed === b.seed;
}
