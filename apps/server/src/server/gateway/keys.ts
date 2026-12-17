import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EDGE_KEY_PATTERN } from "@atalaya/protocol";

export interface NewEdgeKey {
  /** Shown to the user once, never stored. */
  key: string;
  prefix: string;
  hash: string;
}

/** `atl_edge_<8 hex prefix>_<43 chars>`: 256 bits of secret. Only the prefix and a SHA-256 hash are stored. */
export function generateEdgeKey(): NewEdgeKey {
  const prefix = randomBytes(4).toString("hex");
  const secret = randomBytes(32).toString("base64url");
  const key = `atl_edge_${prefix}_${secret}`;
  return { key, prefix, hash: hashEdgeKey(key) };
}

export function hashEdgeKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function parseEdgeKey(key: string): { prefix: string } | null {
  const m = EDGE_KEY_PATTERN.exec(key);
  return m ? { prefix: m[1]! } : null;
}

export function edgeKeyMatches(key: string, storedHash: string): boolean {
  const a = Buffer.from(hashEdgeKey(key), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
