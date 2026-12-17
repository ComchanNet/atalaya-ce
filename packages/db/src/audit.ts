import { createHash } from "node:crypto";
import { desc, sql } from "drizzle-orm";
import type { Database } from "./client";
import { auditEvents } from "./schema";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

export interface AuditEventInput {
  actorKind: "user" | "system" | "edge";
  actorUserId?: string | null;
  action: string;
  resourceType?: string | null;
  resourceId?: string | null;
  commandId?: string | null;
  details?: Record<string, unknown>;
  ip?: string | null;
  userAgent?: string | null;
}

const AUDIT_CHAIN_LOCK = 727002;

/** Canonical JSON: object keys sorted, so the same event always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function chainHash(prevHash: Buffer | null, event: AuditEventInput, occurredAt: Date): Buffer {
  const h = createHash("sha256");
  if (prevHash) h.update(prevHash);
  h.update(canonicalJson({ ...event, occurredAt: occurredAt.toISOString() }));
  return h.digest();
}

/** Appends one event to the hash chain. Inside a caller's transaction this becomes a savepoint. */
export async function appendAuditEvent(db: Database | Tx, event: AuditEventInput): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK})`);
    const [last] = await tx
      .select({ hash: auditEvents.hash })
      .from(auditEvents)
      .orderBy(desc(auditEvents.id))
      .limit(1);
    const occurredAt = new Date();
    const prevHash = last?.hash ?? null;
    await tx.insert(auditEvents).values({
      ...event,
      details: event.details ?? {},
      occurredAt,
      prevHash,
      hash: chainHash(prevHash, event, occurredAt),
    });
  });
}
