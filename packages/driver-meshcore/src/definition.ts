// MeshCore, server half: plans repeater operations and interprets the results. Pure.
import {
  checkVersion,
  compareVersions,
  parseVersion,
  REDACTED,
  sameConfigValue,
  type ApplyResult,
  type ConfigChange,
  type ConfigFieldDescriptor,
  type ConfigReadResult,
  type ConfigValues,
  type FieldReadState,
  type NormalizedTelemetry,
  type PlanContext,
  type TechnologyDefinition,
} from "@atalaya/driver-core";
import {
  neighboursResultSchema,
  parseNeighboursCli,
  type NeighboursResult,
  type Operation,
  type OperationResult,
} from "@atalaya/protocol";
import {
  boardFromReply,
  classifyReply,
  cliName,
  COMPANION_FIRMWARE,
  FIELDS,
  fitsBoard,
  ReadError,
  REPEATER_FIRMWARE,
  stripReplyPrefix,
  type FieldSpec,
} from "./cli-table";
import { COMPANION_FIELDS } from "./companion-table";

type CliOp = Extract<Operation, { kind: "cli" }>;

/** The settings of what is managed: a repeater, or the edge's own radio. */
const fieldsOf = (ctx?: PlanContext) => (ctx?.product === "radio" ? COMPANION_FIELDS : FIELDS);
const fieldOf = (key: string, ctx?: PlanContext) => fieldsOf(ctx).find((f) => f.key === key);

const describe = (f: FieldSpec): ConfigFieldDescriptor => {
  const {
    names: _n,
    part: _p,
    parse: _parse,
    format: _format,
    read: _r,
    raw: _raw,
    same: _same,
    write: _w,
    writes: _ws,
    alsoRead: _a,
    boards: _b,
    ...d
  } = f;
  return d;
};

/** Fields grouped by CLI name, so a shared command (`radio`) is read or written once. */
function byCommand(fields: FieldSpec[], ctx: PlanContext = {}): Map<string, FieldSpec[]> {
  const out = new Map<string, FieldSpec[]>();
  for (const f of fields) {
    const name = cliName(f, ctx.firmware, ctx.board);
    if (!name) continue;
    out.set(name, [...(out.get(name) ?? []), f]);
  }
  return out;
}

const login: Operation = { kind: "login", role: "admin" };
/** The edge's own radio is not logged in to. */
const loginFor = (ctx?: PlanContext): Operation[] => (ctx?.product === "radio" ? [] : [login]);

/** The command that reads a field under one of its CLI names. */
const readCommand = (f: FieldSpec, name: string) => f.read ?? `get ${name}`;
/**
 * A setting that gets no reply is asked again, 5 s later, up to 3 more times: over LoRa one lost
 * packet is enough to miss it.
 */

/** A reply firmware gives for a command it does not know (MeshCore's region handler answers this). */
const UNKNOWN_SUBCOMMAND = /^Err - \?\?/;

/** Version from a `ver` reply such as "v1.9.1-6cd8bde (Build: 03-Oct-2025)". */
export function firmwareFromVer(reply: string): string | undefined {
  const m = stripReplyPrefix(reply).match(/v?(\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : undefined;
}

function parseCommand(
  fields: FieldSpec[],
  reply: string,
  values: ConfigValues,
  states: Record<string, FieldReadState>,
  known: ConfigValues = {},
) {
  const kind = classifyReply(reply);
  const body = stripReplyPrefix(reply);
  if (kind !== "ok") {
    for (const f of fields)
      states[f.key] = {
        status: kind === "unsupported" ? "unsupported" : "error",
        detail: body.slice(0, 200),
      };
    return;
  }
  const parts = fields.some((f) => f.part !== undefined) ? body.split(",") : [body];
  for (const f of fields) {
    const raw = f.raw ? reply : parts[f.part ?? 0];
    try {
      if (raw === undefined) throw new Error("missing value");
      const value = f.parse(raw);
      const before = known[f.key];
      // Not a value that is itself such a rounded reading, as older snapshots hold.
      const keep = before !== undefined && String(before) !== raw.trim() && f.same?.(before, value);
      values[f.key] = keep ? before : value;
      states[f.key] = { status: "ok" };
    } catch (err) {
      const message = (err as Error).message;
      states[f.key] = {
        status: "error",
        detail: (err instanceof ReadError ? message : `Unexpected reply: ${message}`).slice(0, 200),
      };
    }
  }
}

const TELEMETRY_KEYS: Record<string, keyof Omit<NormalizedTelemetry, "extra">> = {
  batteryMv: "batteryMv",
  noiseFloor: "noiseFloor",
  lastRssi: "lastRssi",
  lastSnr: "lastSnr",
  uptimeS: "uptimeS",
  txAirtimeS: "txAirtimeS",
  rxAirtimeS: "rxAirtimeS",
  packetsRecv: "packetsRecv",
  packetsSent: "packetsSent",
  txQueueLen: "txQueueLen",
  errEvents: "errEvents",
};

// CLI commands by risk. Anything not listed as read or dangerous is a write.
const READ_COMMANDS =
  /^(ver|board|clock|powersaving|neighbors|neighbours|stats-core|stats-radio|stats-packets|get\s+\S+|region(\s+(home|default))?|region\s+(get|list)\s+\S+)$/i;
/**
 * Settings that hold a secret. All but `guest.password` are in newer or observer firmware only, or
 * read back over the serial port only, and none has a field of its own.
 */
const SECRET_SETTINGS =
  "(?:(?:guest|ro|web)\\.password|prv\\.key|bridge\\.secret|wifi\\.pwd|alert\\.psk|mqtt\\d*\\.(?:password|token)|atalaya\\.key|pin)";
const SECRET_SET = new RegExp(`^(\\s*set\\s+${SECRET_SETTINGS}\\s+).+$`, "i");
/**
 * Commands whose replies can carry a secret: the new password is echoed, or read back. The firmware
 * compares only the start of the name, so nothing is said about what follows it.
 */
const SECRET_REPLY = new RegExp(`^(password\\b|(get|set)\\s+${SECRET_SETTINGS})`, "i");
/**
 * Never sent twice: a repeater rebooting or erasing does not reply, so no reply does not mean it
 * did not happen.
 */
const NOT_REPEATED = /^(reboot|erase|start\s+ota)\b/i;
const DANGEROUS_COMMANDS =
  /^(reboot|erase|start\s+ota|password\b|setperm\b|set\s+(freq|bw|sf|cr|prv\.key|web\.password|atalaya\.\w+)\b|clear\s+stats|region\s+load\b)/i;
/**
 * Lines that change the admin password or the access list, or erase the repeater; that give it
 * another identity, or its web page another password; or that point a device at another Atalaya.
 * Matched by how they start, since the firmware compares only that for some commands.
 */
const CONTROL_COMMANDS = /^(password|setperm|erase|set\s+(prv\.key|web\.password|atalaya\.))/i;
/** Settings the form asks to confirm, by CLI name: `set` lines for them are as dangerous. */
const dangerousSettings = (fields: FieldSpec[]) =>
  new Set(
    fields.filter((f) => f.danger === "dangerous").flatMap((f) => f.names.map((n) => n.name.toLowerCase())),
  );
const DANGEROUS_SETTINGS = dangerousSettings(FIELDS);
/** On the edge's own radio, others can cut its connection to Atalaya too. */
const DANGEROUS_ON_RADIO = new Set([...dangerousSettings(COMPANION_FIELDS), "wifi.clear", "wifi.enabled"]);
const READ_ON_RADIO = /^(memory|gps|ota\s+check)$/i;
/** Turned off, it needs someone to go there and turn it on. */
const DANGEROUS_LINE_ON_RADIO = /^(poweroff|shutdown)\b/i;

/** The first repeater firmware that answers the paged neighbors request (REQ_TYPE_GET_NEIGHBOURS). */
export const NEIGHBOURS_FIRMWARE = "1.9.0";
/**
 * Rows a neighbors request asks for. A repeater fits 14 in a packet; shorter packets were lost
 * less on a real link.
 */
export const NEIGHBOURS_PAGE_SIZE = 8;

export const meshcore: TechnologyDefinition = {
  id: "meshcore",
  displayName: "MeshCore",
  capabilities: { cli: true, remoteConfig: true, telemetry: true, neighbours: true, reboot: true },

  checkFirmware(product, version) {
    return product === "node"
      ? checkVersion(version, { ...REPEATER_FIRMWARE, product: "repeater" })
      : checkVersion(version, { ...COMPANION_FIRMWARE, product: "companion", allowUnknown: true });
  },

  configFields(ctx?: PlanContext) {
    return fieldsOf(ctx)
      .filter((f) => cliName(f, ctx?.firmware, ctx?.board))
      .map(describe);
  },

  planConfigRead(ctx = {}) {
    const wanted = fieldsOf(ctx).filter((f) => !f.writeOnly && (!ctx.fields || ctx.fields.includes(f.key)));
    const ops: Operation[] = [...loginFor(ctx), { kind: "cli", command: "ver", expect: "value" }];
    // A full read asks the board too: it decides which board-only settings to read next time, or
    // straight after this read when they were not known yet.
    if (!ctx.fields) ops.push({ kind: "cli", command: "board", expect: "value", optional: true });
    for (const [name, specs] of byCommand(wanted, ctx))
      ops.push({
        kind: "cli",
        command: readCommand(specs[0]!, name),
        expect: "value",
        optional: true,
      });
    return ops;
  },

  parseConfigRead(operations, results, ctx = {}) {
    const values: ConfigValues = {};
    const fields: Record<string, FieldReadState> = {};
    let firmware: string | undefined;
    let board: string | undefined;
    const resultAt = new Map(results.map((r) => [r.index, r]));
    // Which fields each `get` addressed. The read may have been planned for other firmware than
    // the repeater reports, so match on the names the plan used.
    const readable = fieldsOf(ctx).filter((f) => !f.writeOnly);
    const commands = new Map<string, FieldSpec[]>();
    for (const f of readable)
      for (const n of f.names) {
        const cmd = readCommand(f, n.name);
        commands.set(cmd, [...(commands.get(cmd) ?? []).filter((x) => x.key !== f.key), f]);
      }

    operations.forEach((op, index) => {
      if (op.kind !== "cli") return;
      const r = resultAt.get(index);
      if (op.command === "ver") {
        if (r?.ok && typeof r.data === "string") firmware = firmwareFromVer(r.data);
        return;
      }
      if (op.command === "board") {
        if (r?.ok && typeof r.data === "string") board = boardFromReply(r.data);
        return;
      }
      const specs = commands.get(op.command);
      if (!specs) return;
      if (!r) {
        for (const f of specs) fields[f.key] = { status: "not_read" };
      } else if (!r.ok) {
        const status =
          r.code === "timeout"
            ? "timeout"
            : r.code === "unsupported" || UNKNOWN_SUBCOMMAND.test(r.error ?? "")
              ? "unsupported"
              : "error";
        for (const f of specs)
          fields[f.key] = { status, ...(r.error ? { detail: r.error.slice(0, 200) } : {}) };
      } else {
        parseCommand(
          specs,
          typeof r.data === "string" ? r.data : String(r.data ?? ""),
          values,
          fields,
          ctx.known,
        );
      }
    });
    const onBoard = board ?? ctx.board;
    const complete = readable
      .filter((f) => fitsBoard(f, onBoard))
      .every((f) => fields[f.key]?.status === "ok" || fields[f.key]?.status === "unsupported");
    return {
      values,
      fields,
      ...(firmware ? { firmware } : {}),
      ...(board ? { board } : {}),
      complete,
    } satisfies ConfigReadResult;
  },

  diffConfig(current, desired, ctx) {
    const changes: ConfigChange[] = [];
    for (const [key, to] of Object.entries(desired)) {
      const f = fieldOf(key, ctx);
      if (!f) continue;
      if (!f.writeOnly && sameConfigValue(current[key], to)) continue;
      changes.push({ key, from: f.writeOnly ? undefined : current[key], to });
    }
    return changes;
  },

  planConfigApply(changes, current, ctx = {}) {
    const ops: Operation[] = loginFor(ctx);
    const touched = changes.map((c) => fieldOf(c.key, ctx)).filter((f): f is FieldSpec => !!f);
    const after = { ...current, ...Object.fromEntries(changes.map((c) => [c.key, c.to])) };
    for (const [name, specs] of byCommand(touched, ctx)) {
      if (specs.some((f) => f.write)) {
        for (const f of specs) {
          const change = changes.find((c) => c.key === f.key)!;
          for (const command of f.write!(current[f.key], change.to, after))
            ops.push({ kind: "cli", command, expect: "ok", optional: true });
        }
      } else if (specs.some((f) => f.part !== undefined)) {
        // A shared command needs all its parts: changed ones from `changes`, the rest from `current`.
        const all = fieldsOf(ctx)
          .filter((f) => cliName(f, ctx.firmware, ctx.board) === name)
          .sort((a, b) => (a.part ?? 0) - (b.part ?? 0));
        const parts = all.map((f) => {
          const v = changes.find((c) => c.key === f.key)?.to ?? current[f.key];
          if (v === undefined)
            throw new Error(`Cannot set ${name}: ${f.label} is unknown. Read the settings first.`);
          return f.format(v);
        });
        ops.push({ kind: "cli", command: `set ${name} ${parts.join(",")}`, expect: "ok", optional: true });
      } else {
        for (const f of specs) {
          const change = changes.find((c) => c.key === f.key)!;
          ops.push({
            kind: "cli",
            command: `set ${name} ${f.format(change.to)}`,
            expect: "ok",
            optional: true,
          });
        }
      }
    }
    return ops;
  },

  planVerify(changes, ctx = {}) {
    const fields = [...new Set(changes.flatMap((c) => [c.key, ...(fieldOf(c.key, ctx)?.alsoRead ?? [])]))];
    return meshcore
      .planConfigRead({ ...ctx, fields })
      .filter((op) => !(op.kind === "cli" && op.command === "ver"));
  },

  planApplyAndVerify(changes, current, ctx = {}) {
    // Each `set` is optional, so a setting the node refuses does not stop the others.
    const verify = meshcore.planVerify(changes, ctx).filter((op) => op.kind !== "login");
    return [...meshcore.planConfigApply(changes, current, ctx), ...verify];
  },

  interpretApply(changes, operations, results, ctx = {}) {
    const resultAt = new Map(results.map((r) => [r.index, r]));
    // Which changes each `set` carried.
    const setResult = new Map<string, { ok: boolean; detail?: string }>();
    operations.forEach((op, index) => {
      if (op.kind !== "cli") return;
      const name = op.command.match(/^set\s+(\S+)\s/)?.[1];
      const carried = changes.filter((c) => {
        const f = fieldOf(c.key, ctx);
        if (!f) return false;
        return f.writes ? f.writes.test(op.command) : !!name && cliName(f, ctx.firmware, ctx.board) === name;
      });
      if (!carried.length) return;
      const r = resultAt.get(index);
      // An older edge takes a refusal it does not know for a success: read the reply here too.
      const refused = r?.ok && typeof r.data === "string" && classifyReply(r.data) !== "ok";
      const state = !r
        ? { ok: false, detail: "Not sent: the command stopped before this setting." }
        : refused
          ? { ok: false, detail: stripReplyPrefix(String(r.data)).slice(0, 200) }
          : r.ok
            ? { ok: true }
            : {
                ok: false,
                detail: (r.error ?? (r.code === "timeout" ? "No reply." : "Refused.")).slice(0, 200),
              };
      for (const c of carried) {
        // A setting sent as several commands failed if any of them did: keep the first failure.
        if (setResult.get(c.key)?.ok === false) continue;
        const f = fieldOf(c.key, ctx)!;
        setResult.set(
          c.key,
          !state.ok && f.writes
            ? { ok: false, detail: `${op.command}: ${state.detail}`.slice(0, 200) }
            : state,
        );
      }
    });
    const verified = meshcore.parseConfigRead(operations, results, ctx);
    const outcomes: ApplyResult["outcomes"] = {};
    for (const c of changes) {
      const f = fieldOf(c.key, ctx);
      const set = setResult.get(c.key) ?? { ok: false, detail: "Not sent." };
      if (!set.ok) {
        outcomes[c.key] = { outcome: "failed", ...(set.detail ? { detail: set.detail } : {}) };
      } else if (f?.writeOnly) {
        outcomes[c.key] = { outcome: "applied" };
      } else if (verified.fields[c.key]?.status === "ok") {
        const back = verified.values[c.key]!;
        if (f?.same?.(back, c.to)) verified.values[c.key] = c.to;
        outcomes[c.key] = sameConfigValue(verified.values[c.key], c.to)
          ? { outcome: "applied" }
          : { outcome: "mismatch", detail: `Read back as ${String(back)}.` };
      } else {
        const detail = verified.fields[c.key]?.detail;
        outcomes[c.key] = { outcome: "unverified", ...(detail ? { detail } : {}) };
      }
    }
    return { outcomes, verified };
  },

  planEnrol() {
    return [{ kind: "enrol" }];
  },

  planTelemetryCollect(ctx) {
    if (ctx?.product === "radio") return [{ kind: "status" }];
    return [login, { kind: "status" }, { kind: "telemetry" }];
  },

  planNeighboursCollect(ctx) {
    // The paged request is firmware v1.9.0 on; older firmware answers only the CLI, in one reply.
    const v = parseVersion(ctx?.firmware);
    const paged = ctx?.paged !== false && (!v || compareVersions(v, NEIGHBOURS_FIRMWARE) >= 0);
    if (!paged) return [login, { kind: "cli", command: "neighbors", expect: "value" }];
    return [
      login,
      {
        kind: "neighbours",
        pageSize: NEIGHBOURS_PAGE_SIZE,
        prefixBytes: 4,
        ...(ctx?.offset ? { offset: ctx.offset } : {}),
      },
    ];
  },

  normalizeNeighbours(operations, results): NeighboursResult | null {
    for (const r of results) {
      const op = operations[r.index];
      if (!r.ok || !op) continue;
      if (op.kind === "neighbours") {
        const parsed = neighboursResultSchema.safeParse(r.data);
        if (parsed.success) return parsed.data;
      } else if (op.kind === "cli" && /^neighbou?rs$/i.test(op.command) && typeof r.data === "string") {
        const rows = parseNeighboursCli(r.data);
        return { total: rows.length, offset: 0, rows, complete: true, pages: 1, source: "cli" };
      }
    }
    return null;
  },

  normalizeTelemetry(operations, results: OperationResult[]) {
    const out: NormalizedTelemetry = { extra: {} };
    for (const r of results) {
      const op = operations[r.index];
      if (!r.ok || !op || !r.data || typeof r.data !== "object") continue;
      if (op.kind === "status") {
        for (const [k, v] of Object.entries(r.data as Record<string, unknown>)) {
          const key = TELEMETRY_KEYS[k];
          if (key && typeof v === "number") out[key] = v;
          else out.extra[k] = v;
        }
      } else if (op.kind === "telemetry") {
        const lpp = (r.data as { lpp?: unknown }).lpp ?? r.data;
        out.extra.lpp = lpp;
        const temp = Array.isArray(lpp)
          ? (lpp as { type?: string; value?: unknown }[]).find((s) => s.type === "temperature")?.value
          : undefined;
        if (typeof temp === "number" && Number.isFinite(temp)) out.temperatureC = temp;
      }
    }
    return out;
  },

  redact(op) {
    if (op.kind === "flash" && op.wifi) return { ...op, wifi: { ...op.wifi, password: REDACTED } };
    if (op.kind !== "cli") return op;
    const redacted = op.command
      .replace(/^(\s*password\s+).+$/i, `$1${REDACTED}`)
      .replace(SECRET_SET, `$1${REDACTED}`);
    return redacted === op.command ? op : ({ ...op, command: redacted } satisfies CliOp);
  },

  redactResult(op, result) {
    if (op?.kind !== "cli" || !SECRET_REPLY.test(op.command.trim())) return result;
    const hide = (v: unknown) => (typeof v === "string" ? REDACTED : v);
    // Older edges name the line, password included, when it gets no reply. The other codes here
    // come with the edge's own words; anything else may be the repeater's.
    const error =
      result.code === "timeout"
        ? "No reply."
        : ["unreachable", "untrusted", "auth"].includes(result.code ?? "")
          ? result.error
          : REDACTED;
    return {
      ...result,
      ...(result.data !== undefined ? { data: hide(result.data) } : {}),
      ...(result.error !== undefined ? { error } : {}),
    };
  },

  cliTouches(command, ctx = {}) {
    const c = command.trim();
    const written = fieldsOf(ctx).filter((f) => f.writes?.test(c) && cliName(f, ctx.firmware, ctx.board));
    if (written.length) return [...new Set(written.flatMap((f) => [f.key, ...(f.alsoRead ?? [])]))];
    const m = c.match(/^set\s+(\S+)/i);
    if (!m) return [];
    const name = m[1]!.toLowerCase();
    return [...byCommand(fieldsOf(ctx), ctx).entries()]
      .filter(([n]) => n.toLowerCase() === name)
      .flatMap(([, fs]) => fs.map((f) => f.key));
  },

  repeatable(op) {
    // A neighbors walk asks again for each page itself; a step retry would start it over from the
    // first page.
    if (op.kind === "reboot" || op.kind === "update" || op.kind === "flash" || op.kind === "neighbours")
      return false;
    return op.kind !== "cli" || !NOT_REPEATED.test(op.command.trim());
  },

  controlsNode(command) {
    return CONTROL_COMMANDS.test(command.trim());
  },

  classifyCli(command, ctx) {
    const c = command.trim();
    if (DANGEROUS_COMMANDS.test(c)) return "dangerous";
    if (ctx?.product === "radio" && DANGEROUS_LINE_ON_RADIO.test(c)) return "dangerous";
    const setting = /^set\s+(\S+)/i.exec(c)?.[1]?.toLowerCase();
    if (setting && (ctx?.product === "radio" ? DANGEROUS_ON_RADIO : DANGEROUS_SETTINGS).has(setting))
      return "dangerous";
    if (READ_COMMANDS.test(c) || (ctx?.product === "radio" && READ_ON_RADIO.test(c))) return "read";
    return "write";
  },
};
