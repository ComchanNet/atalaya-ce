// The client's address, decided once where a request enters the server.
//
// X-Forwarded-For is a list the client can start: only the entries added by our own proxies are
// trustworthy. With N trusted proxies in front (ATALAYA_TRUSTED_PROXIES), the client is the Nth
// address from the right of [...forwarded-for, socket address]. With none, the socket address is
// the client and the header is ignored.
import type { IncomingMessage } from "node:http";

export function clientIpOf(
  forwardedFor: string | string[] | undefined,
  socketAddress: string | undefined,
  trustedProxies: number,
): string {
  const socket = socketAddress || "unknown";
  if (trustedProxies <= 0 || !forwardedFor) return socket;
  const listed = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const chain = [...listed, socket];
  return chain[Math.max(0, chain.length - 1 - trustedProxies)]!;
}

const PRIVATE = /^(::ffff:)?(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd]/i;

/**
 * Whether the request seems to come through a proxy nobody declared: a neighbor on a private network
 * says whom it forwards for, and ATALAYA_TRUSTED_PROXIES is 0. Everyone then shares its address, in
 * the rate limits and the audit log.
 */
export function undeclaredProxy(req: IncomingMessage, trustedProxies: number): boolean {
  return (
    trustedProxies === 0 && !!req.headers["x-forwarded-for"] && PRIVATE.test(req.socket.remoteAddress ?? "")
  );
}

/**
 * Replaces the request's forwarding headers with the one client address, so everything after
 * (Better Auth's rate limits, the audit log, the edge gateway) reads the same, trusted value.
 */
export function settleClientIp(req: IncomingMessage, trustedProxies: number): string {
  const ip = clientIpOf(req.headers["x-forwarded-for"], req.socket.remoteAddress, trustedProxies);
  req.headers["x-forwarded-for"] = ip;
  delete req.headers["x-real-ip"];
  return ip;
}
