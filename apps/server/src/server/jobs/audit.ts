// Audit chain verification: nightly on worker replicas, and on demand by a site admin.
import { verifyAuditChain, type ChainCheck, type Database } from "@atalaya/db";
import { Queue, Worker, type ConnectionOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { emit } from "../notifications/queue";

export const AUDIT_QUEUE = "audit";
export const VERIFY_SCHEDULER = "audit-verify";
/** 03:17 UTC every day. */
export const VERIFY_PATTERN = "17 3 * * *";
const STATE_KEY = "atalaya:audit:chain";
const LOCK_KEY = "atalaya:lock:audit-verify";

export interface ChainState extends ChainCheck {
  checkedAt: string;
  /** The newest entry of the last intact chain: every later check has to find it unchanged. */
  anchor?: { id: number; hash: string };
}

export async function chainState(redis: Redis): Promise<ChainState | null> {
  const raw = await redis.get(STATE_KEY);
  return raw ? (JSON.parse(raw) as ChainState) : null;
}

/**
 * Checks the whole chain from the first row and records the outcome. A full walk every time:
 * resuming from the last good row would miss an older row changed since. Then it looks for the
 * newest row of the last intact chain, since a chain with its end cut off is still a valid one.
 * Returns null if another run holds the lock.
 */
export async function checkAuditChain(
  db: Database,
  redis: Redis,
  opts: { logger?: Logger } = {},
): Promise<ChainState | null> {
  if (!(await redis.set(LOCK_KEY, "1", "EX", 1800, "NX"))) return null;
  try {
    const before = await chainState(redis);
    // Written by a version without anchors: its last row serves, if the chain was intact.
    const known =
      before?.anchor ??
      (before?.ok && before.lastId && before.lastHash
        ? { id: before.lastId, hash: before.lastHash }
        : undefined);
    let r = await verifyAuditChain(db);
    if (r.ok && known) {
      const since = await verifyAuditChain(db, { after: known });
      if (!since.ok) r = { ...r, ok: false, ...(since.broken ? { broken: since.broken } : {}) };
    }
    const anchor = r.ok && r.lastId && r.lastHash ? { id: r.lastId, hash: r.lastHash } : known;
    const state: ChainState = { ...r, checkedAt: new Date().toISOString(), ...(anchor ? { anchor } : {}) };
    await redis.set(STATE_KEY, JSON.stringify(state));
    if (!r.ok) {
      opts.logger?.error({ broken: r.broken }, "audit chain check failed");
      await emit(
        redis,
        {
          event: "admin.audit_chain_broken",
          details: { rowId: r.broken?.id ?? 0, reason: r.broken?.reason ?? "hash" },
          // Once a day at most, however often the check runs.
          dedupKey: `admin.audit_chain_broken:${state.checkedAt.slice(0, 10)}`,
        },
        opts.logger,
      );
    } else
      // With the last hash, so logs kept elsewhere can show later that the log was rewritten.
      opts.logger?.info(
        { checked: r.checked, lastId: r.lastId, lastHash: r.lastHash },
        "audit chain verified",
      );
    return state;
  } finally {
    await redis.del(LOCK_KEY);
  }
}

export function startAuditWorker(opts: { connection: Redis; db: Database; redis: Redis; logger: Logger }) {
  const connection = opts.connection as unknown as ConnectionOptions;
  const queue = new Queue(AUDIT_QUEUE, { connection });
  const ready = queue
    .upsertJobScheduler(
      VERIFY_SCHEDULER,
      { pattern: VERIFY_PATTERN, tz: "UTC" },
      { name: "verify", opts: { removeOnComplete: 30, removeOnFail: 30 } },
    )
    .catch((err: unknown) => opts.logger.error({ err }, "audit schedule failed"));
  const worker = new Worker(
    AUDIT_QUEUE,
    async () => {
      await checkAuditChain(opts.db, opts.redis, { logger: opts.logger });
    },
    { connection, concurrency: 1 },
  );
  worker.on("failed", (_job, err) => opts.logger.error({ err }, "audit chain check errored"));
  return {
    worker,
    ready,
    async close() {
      await worker.close();
      await queue.close();
    },
  };
}
