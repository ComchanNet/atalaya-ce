// What the server does not keep forever. Telemetry samples have their own policy in the database
// (13 months), the audit log is never cut, and settings history stays with its repeater.
import type { Database } from "@atalaya/db";
import { sql, type SQL } from "drizzle-orm";

/** How many days finished work is kept. Set with ATALAYA_KEEP_* (env.ts). */
export interface KeepDays {
  /** Commands a person or the server sent: the CLI log and the repeater's history. */
  commands: number;
  /** Scheduled telemetry and neighbor reads: what they read is in the samples and snapshots. */
  telemetryCommands: number;
  /** Notifications and the record of emails sent. */
  notifications: number;
}

export const KEEP_DAYS: KeepDays = { commands: 365, telemetryCommands: 7, notifications: 90 };

/** Rows removed in one statement, so a first run on a large table holds no long transaction. */
export const PRUNE_BATCH = 5_000;

async function inBatches(db: Database, statement: SQL): Promise<number> {
  let total = 0;
  for (;;) {
    const n = (await db.execute(statement)).rowCount ?? 0;
    total += n;
    if (n < PRUNE_BATCH) return total;
  }
}

/**
 * Removes finished commands and email records past their time. A command that a settings snapshot or
 * change came from stays: the history says who asked for it.
 */
export async function pruneRecords(db: Database, keep: KeepDays = KEEP_DAYS, now = new Date()) {
  const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const commands = (where: SQL) =>
    inBatches(
      db,
      sql`DELETE FROM commands WHERE id IN (
        SELECT c.id FROM commands c
        WHERE ${where} AND c.settled_at IS NOT NULL AND c.change_set_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM config_snapshots s WHERE s.command_id = c.id)
        LIMIT ${PRUNE_BATCH})`,
    );
  return {
    telemetryCommands: await commands(
      sql`c.kind IN ('telemetry', 'neighbours') AND c.origin = 'scheduler' AND c.completed_at < ${before(keep.telemetryCommands)}::timestamptz`,
    ),
    commands: await commands(sql`c.completed_at < ${before(keep.commands)}::timestamptz`),
    emails: await inBatches(
      db,
      sql`DELETE FROM email_deliveries WHERE id IN (
        SELECT id FROM email_deliveries WHERE created_at < ${before(keep.notifications)}::timestamptz
        LIMIT ${PRUNE_BATCH})`,
    ),
  };
}
