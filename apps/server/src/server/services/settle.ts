// What follows a finished command (a snapshot, a change set's outcome, a sample) runs after its
// status is committed, so it can fail or be cut short on its own. `commands.settled_at` records
// that it ran; the gateway's sweeper runs it again for finished commands that lack it.
import { commands, type Database } from "@atalaya/db";
import { and, asc, eq, gt, isNotNull, isNull, lt } from "drizzle-orm";
import type { Redis } from "ioredis";
import { onRadioCommandFinished } from "./radio-device";
import { onRepeaterCommandFinished } from "./repeaters";

/** One run at a time, and the pause before another after a failure. */
const LOCK_MS = 60_000;
/** Older than this, a command is left alone: its follow-up has failed for days. */
const GIVE_UP_MS = 7 * 86_400_000;
const lockKey = (id: string) => `atalaya:lock:settle:${id}`;

/**
 * Runs a finished command's follow-up. Returns false when another run holds it. A failure is
 * thrown and leaves the lock to expire, so the next try comes about a minute later.
 */
export async function settleCommand(db: Database, redis: Redis, commandId: string): Promise<boolean> {
  if (!(await redis.set(lockKey(commandId), "1", "PX", LOCK_MS, "NX"))) return false;
  const [cmd] = await db
    .select({ completedAt: commands.completedAt })
    .from(commands)
    .where(eq(commands.id, commandId));
  if (cmd?.completedAt) {
    await onRepeaterCommandFinished(db, redis, commandId);
    await onRadioCommandFinished(db, redis, commandId);
    // Not if a late result replaced this outcome meanwhile: that one still has to run.
    await db
      .update(commands)
      .set({ settledAt: new Date() })
      .where(and(eq(commands.id, commandId), eq(commands.completedAt, cmd.completedAt)));
  }
  await redis.del(lockKey(commandId));
  return true;
}

/** Finished commands whose follow-up has not run, oldest first. */
export async function unsettledCommands(db: Database, now = new Date()): Promise<string[]> {
  const rows = await db
    .select({ id: commands.id })
    .from(commands)
    .where(
      and(
        isNull(commands.settledAt),
        isNotNull(commands.completedAt),
        // Younger ones are most likely being settled right now.
        lt(commands.completedAt, new Date(now.getTime() - 30_000)),
        gt(commands.completedAt, new Date(now.getTime() - GIVE_UP_MS)),
      ),
    )
    .orderBy(asc(commands.completedAt))
    .limit(50);
  return rows.map((r) => r.id);
}
