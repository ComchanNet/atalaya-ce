import { createHash } from "node:crypto";
import { asc, desc, eq, gt, sql } from "drizzle-orm";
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

type AuditRow = typeof auditEvents.$inferSelect;

const OPTIONAL = ["actorUserId", "resourceType", "resourceId", "commandId", "ip", "userAgent"] as const;

/** The hashed form of an event: every field present, `null` when absent, details as stored. */
function record(event: AuditEventInput, occurredAt: Date): Record<string, unknown> {
  return {
    actorKind: event.actorKind,
    action: event.action,
    ...Object.fromEntries(OPTIONAL.map((k) => [k, event[k] ?? null])),
    details: JSON.parse(JSON.stringify(event.details ?? {})) as unknown,
    occurredAt: occurredAt.toISOString(),
  };
}

const sha256 = (prevHash: Buffer | null, body: Record<string, unknown>) => {
  const h = createHash("sha256");
  if (prevHash) h.update(prevHash);
  h.update(canonicalJson(body));
  return h.digest();
};

export function chainHash(prevHash: Buffer | null, event: AuditEventInput, occurredAt: Date): Buffer {
  return sha256(prevHash, record(event, occurredAt));
}

/**
 * Whether a stored row's hash matches its content. Rows written before every field was hashed
 * left absent fields out instead of hashing them as null; those forms are accepted too, since
 * leaving out an empty field changes no recorded fact.
 */
export function rowHashMatches(row: AuditRow, prevHash: Buffer | null): boolean {
  const full = record(row as AuditEventInput, row.occurredAt);
  if (sha256(prevHash, full).equals(row.hash)) return true;
  const empty = [
    ...OPTIONAL.filter((k) => row[k] === null),
    ...(Object.keys(row.details ?? {}).length === 0 ? (["details"] as const) : []),
  ];
  for (let mask = 1; mask < 1 << empty.length; mask++) {
    const body = { ...full };
    empty.forEach((k, i) => {
      if (mask & (1 << i)) delete body[k];
    });
    if (sha256(prevHash, body).equals(row.hash)) return true;
  }
  return false;
}

/** Appends one event to the hash chain. Inside a caller's transaction this becomes a savepoint. */
export async function appendAuditEvent(db: Database | Tx, event: AuditEventInput): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK})`);
    // Hashed as Postgres will print it back, so the stored row verifies.
    const ip = event.ip
      ? ((await tx.execute<{ ip: string }>(sql`SELECT ${event.ip}::inet AS ip`)).rows[0]?.ip ?? null)
      : null;
    const [last] = await tx
      .select({ hash: auditEvents.hash })
      .from(auditEvents)
      .orderBy(desc(auditEvents.id))
      .limit(1);
    const occurredAt = new Date();
    const prevHash = last?.hash ?? null;
    const stored = {
      ...event,
      ip,
      details: JSON.parse(JSON.stringify(event.details ?? {})) as Record<string, unknown>,
    };
    await tx.insert(auditEvents).values({
      ...stored,
      occurredAt,
      prevHash,
      hash: chainHash(prevHash, stored, occurredAt),
    });
  });
}

export interface ChainCheck {
  ok: boolean;
  /** Rows checked in this run. */
  checked: number;
  /** The last row that checked out, to resume from. */
  lastId: number | null;
  lastHash: string | null;
  /** The first row that does not check out, and why. */
  broken?: { id: number; reason: "hash" | "link" | "missing" };
}

/**
 * Walks the chain in id order: each row must point at the previous row's hash and hash to its
 * own. From `after` (a previously verified row) it checks only what was added since, after
 * making sure that row is still there unchanged.
 */
export async function verifyAuditChain(
  db: Database,
  opts: { after?: { id: number; hash: string }; batch?: number } = {},
): Promise<ChainCheck> {
  const batch = opts.batch ?? 1000;
  let prev: Buffer | null = null;
  let lastId = 0;
  if (opts.after) {
    const [row] = await db.select().from(auditEvents).where(eq(auditEvents.id, opts.after.id));
    if (!row || row.hash.toString("hex") !== opts.after.hash)
      return {
        ok: false,
        checked: 0,
        lastId: null,
        lastHash: null,
        broken: { id: opts.after.id, reason: "missing" },
      };
    prev = row.hash;
    lastId = row.id;
  }
  let checked = 0;
  for (;;) {
    const rows = await db
      .select()
      .from(auditEvents)
      .where(gt(auditEvents.id, lastId))
      .orderBy(asc(auditEvents.id))
      .limit(batch);
    for (const row of rows) {
      const linked = prev === null ? row.prevHash === null : !!row.prevHash && row.prevHash.equals(prev);
      const reason = !linked ? "link" : !rowHashMatches(row, row.prevHash) ? "hash" : null;
      if (reason)
        return {
          ok: false,
          checked,
          lastId: lastId || null,
          lastHash: prev?.toString("hex") ?? null,
          broken: { id: row.id, reason },
        };
      checked++;
      prev = row.hash;
      lastId = row.id;
    }
    if (rows.length < batch) break;
  }
  return { ok: true, checked, lastId: lastId || null, lastHash: prev?.toString("hex") ?? null };
}
