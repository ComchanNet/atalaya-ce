import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { edges, type Database } from "@atalaya/db";
import { EDGE_KEY_PATTERN } from "@atalaya/protocol";
import { and, eq, isNull } from "drizzle-orm";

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

/** The edge a request's `Authorization` header names, if its key is right and not revoked. */
export async function edgeOfKey(db: Database, header: string | null | undefined) {
  const key = header?.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  const parsed = key ? parseEdgeKey(key) : null;
  if (!key || !parsed) return null;
  const [edge] = await db
    .select({ id: edges.id, ownerId: edges.ownerId, keyHash: edges.keyHash })
    .from(edges)
    .where(and(eq(edges.keyPrefix, parsed.prefix), isNull(edges.revokedAt)))
    .limit(1);
  return edge && edgeKeyMatches(key, edge.keyHash) ? edge : null;
}

export function edgeKeyMatches(key: string, storedHash: string): boolean {
  const a = Buffer.from(hashEdgeKey(key), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
