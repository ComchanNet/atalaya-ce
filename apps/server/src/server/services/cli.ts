// Remote CLI: one line at a time, Owner and Admin only, and a few lines for the owner alone. Every
// line is audited when it is sent and when it finishes, with passwords redacted from the line and from
// the reply.
import { can } from "@atalaya/auth-policy";
import type { repeaters } from "@atalaya/db";
import { appendAuditEvent, auditEvents, commands, users, type Database } from "@atalaya/db";
import type { PlanContext, TechnologyDefinition } from "@atalaya/driver-core";
import type { Operation } from "@atalaya/protocol";
import { and, desc, eq, sql } from "drizzle-orm";
import { ForbiddenError, requireRepeater } from "../dal";
import { limit, RULES } from "../rate-limit";
import { definitions } from "../drivers";
import { audit } from "./audit";
import { assertNotApplying } from "./config";
import { ConflictError, type Ctx } from "./edges";
import { commandRepeater, isLate, planContext, TRUSTED, type RepeaterStatus } from "./repeater-core";

/** Room for a line, its login and their retries after no reply (see STEP_RETRY). */
export const CLI_TIMEOUT_MS = 150_000;
export const CLI_MAX_LENGTH = 160;
/** Lines per user per minute, across all repeaters. */
export const CLI_RATE_LIMIT = RULES.cli.limit;

export type CliClass = "read" | "write" | "dangerous";

export type CliResult =
  | { status: "sent"; commandId: string; classification: CliClass; command: string }
  /** Dangerous: nothing was sent. Send again with the repeater's name typed as `confirm`. */
  | { status: "confirm"; classification: "dangerous"; command: string; repeaterName: string };

export interface CliEntry {
  id: string;
  at: Date;
  command: string;
  status: string;
  reply: string | null;
  error: string | null;
  by: string | null;
}

/** A single printable line. */
export function cleanCliLine(line: string): string {
  const command = line.trim();
  if (!command) throw new ConflictError("Type a command.");
  if (command.length > CLI_MAX_LENGTH)
    throw new ConflictError(`Commands are at most ${CLI_MAX_LENGTH} characters.`);
  for (let i = 0; i < command.length; i++) {
    const c = command.charCodeAt(i);
    if (c < 32 || c === 127) throw new ConflictError("Commands are a single line of printable text.");
  }
  // The firmware skips two bytes and a "|" in front of a line, so what runs would not be what was
  // checked here. The edge puts its own there (see #tag in the MeshCore runtime).
  if (Buffer.from(command)[2] === 0x7c)
    throw new ConflictError('Leave out the tag in front of the command ("ab|"). Atalaya adds its own.');
  return command;
}

/** Sends one CLI line to a repeater through its owner's radio. */
export async function runCli(
  ctx: Ctx,
  repeaterId: string,
  line: string,
  opts: { confirm?: string } = {},
): Promise<CliResult> {
  const { repeater: rep, role } = await requireRepeater(ctx, repeaterId, "cli:use");
  const command = cleanCliLine(line);
  if (!TRUSTED.includes(rep.status as RepeaterStatus)) throw new ConflictError("Enroll the radio first.");
  const driver = definitions.get(rep.technology);
  if (driver.controlsNode(command) && !can(role, "cli:control"))
    throw new ForbiddenError(
      "Only the owner can send this: it changes who controls the repeater, or erases it.",
    );
  const classification = driver.classifyCli(command);
  const op: Operation = /^reboot$/i.test(command) ? { kind: "reboot" } : { kind: "cli", command };
  const shown = driver.redact(op);
  const shownCommand = shown.kind === "cli" ? shown.command : command;
  if (classification === "dangerous" && opts.confirm?.trim() !== rep.name)
    return { status: "confirm", classification, command: shownCommand, repeaterName: rep.name };
  if (classification !== "read") await assertNotApplying(ctx.redis, rep.id);
  await limit(ctx.redis, "cli", ctx.userId);
  const { command: cmd } = await commandRepeater(ctx, rep, {
    kind: "cli",
    operations: [{ kind: "login", role: "admin" }, op],
    priority: "interactive",
    timeoutMs: CLI_TIMEOUT_MS,
  });
  await audit(ctx, {
    action: "cli.command",
    resourceType: "repeater",
    resourceId: rep.id,
    commandId: cmd.id,
    details: {
      command: shownCommand,
      classification,
      ...(classification === "dangerous" ? { confirmed: true } : {}),
    },
  });
  return { status: "sent", commandId: cmd.id, classification, command: shownCommand };
}

type Results = { index: number; ok: boolean; data?: unknown; error?: string }[];

/** The line and reply of a CLI command, as stored (redacted). */
export function cliLineOf(cmd: { operations: unknown; result: unknown; error: string | null }) {
  const ops = (cmd.operations ?? []) as Operation[];
  const index = ops.findIndex((o) => o.kind === "cli" || o.kind === "reboot");
  const op = ops[index];
  const command = op?.kind === "cli" ? op.command : op?.kind === "reboot" ? "reboot" : "";
  const results = ((cmd.result as { results?: Results } | null)?.results ?? []) as Results;
  const r = results.find((x) => x.index === index);
  const login = results.find((x) => x.index === 0);
  const reply = r?.ok
    ? typeof r.data === "string"
      ? r.data
      : r.data === undefined
        ? ""
        : JSON.stringify(r.data)
    : null;
  const error =
    r && !r.ok ? (r.error ?? "failed") : login && !login.ok ? (login.error ?? "Login failed") : cmd.error;
  return { command, reply, error };
}

/** Recent CLI lines on a repeater, oldest first, for the console. */
export async function cliLog(ctx: Ctx, repeaterId: string, limit = 40): Promise<CliEntry[]> {
  await requireRepeater(ctx, repeaterId, "cli:use");
  return cliEntries(ctx.db, and(eq(commands.repeaterId, repeaterId), eq(commands.kind, "cli"))!, limit);
}

/** One CLI line, for the console to show its reply. */
export async function cliEntry(ctx: Ctx, repeaterId: string, commandId: string): Promise<CliEntry | null> {
  await requireRepeater(ctx, repeaterId, "cli:use");
  const [entry] = await cliEntries(
    ctx.db,
    and(eq(commands.repeaterId, repeaterId), eq(commands.kind, "cli"), eq(commands.id, commandId))!,
    1,
  );
  return entry ?? null;
}

export async function cliEntries(
  db: Database,
  where: ReturnType<typeof eq>,
  limit: number,
): Promise<CliEntry[]> {
  const rows = await db
    .select({
      id: commands.id,
      queuedAt: commands.queuedAt,
      status: commands.status,
      operations: commands.operations,
      result: commands.result,
      error: commands.error,
      by: users.name,
    })
    .from(commands)
    .leftJoin(users, eq(users.id, commands.requestedBy))
    .where(where)
    .orderBy(desc(commands.queuedAt))
    .limit(limit);
  return rows
    .reverse()
    .map((c) => ({ id: c.id, at: c.queuedAt, status: c.status, by: c.by, ...cliLineOf(c) }));
}

/**
 * When a CLI command finishes: audit the reply, and if it changed a setting Atalaya models, read
 * that setting again so the saved settings stay true.
 */
export async function onCliFinished(
  db: Database,
  redis: Ctx["redis"],
  cmd: typeof commands.$inferSelect,
  rep: typeof repeaters.$inferSelect,
): Promise<{ reread: string[] }> {
  const command = await auditCliReply(db, cmd, { resourceType: "repeater", resourceId: rep.id });
  if (cmd.status !== "succeeded") return { reread: [] };
  const driver = definitions.get(rep.technology);
  const plan = planContext(rep);
  const fields = readableTouched(driver, command, plan);
  if (!fields.length) return { reread: [] };
  const issued = await commandRepeater({ db, redis, userId: rep.ownerId }, rep, {
    kind: "config.read",
    operations: driver.planConfigRead({ ...plan, fields }),
    priority: "read",
    timeoutMs: 300_000,
    origin: "system",
  }).catch(() => undefined);
  // Not issued (the radio was disabled, say): nothing is being read.
  return { reread: issued ? fields : [] };
}

/** The settings a line may have changed that can be read back. */
export function readableTouched(driver: TechnologyDefinition, command: string, plan: PlanContext): string[] {
  const readable = new Set(
    driver
      .configFields(plan)
      .filter((f) => !f.writeOnly)
      .map((f) => f.key),
  );
  return driver.cliTouches(command, plan).filter((k) => readable.has(k));
}

/** Records a console line's reply in the audit log, once. Returns the line. */
export async function auditCliReply(
  db: Database,
  cmd: typeof commands.$inferSelect,
  on: { resourceType: "repeater" | "radio"; resourceId: string },
): Promise<string> {
  const { command, reply, error } = cliLineOf(cmd);
  const late = isLate(cmd);
  // Run again after a failure part-way: the reply is audited once.
  const [audited] = await db
    .select({ id: auditEvents.id })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.resourceType, on.resourceType),
        eq(auditEvents.resourceId, on.resourceId),
        eq(auditEvents.commandId, cmd.id),
        eq(auditEvents.action, "cli.finished"),
        ...(late ? [sql`${auditEvents.details} @> '{"late":true}'::jsonb`] : []),
      ),
    )
    .limit(1);
  if (!audited)
    await appendAuditEvent(db, {
      actorKind: "system",
      action: "cli.finished",
      ...on,
      commandId: cmd.id,
      details: {
        command,
        requestedBy: cmd.requestedBy,
        status: cmd.status,
        ...(late ? { late: true } : {}),
        ...(reply !== null ? { reply: reply.slice(0, 500) } : {}),
        ...(error ? { error: error.slice(0, 500) } : {}),
      },
    });
  return command;
}
