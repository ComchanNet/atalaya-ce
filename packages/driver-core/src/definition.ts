// The server half of a technology driver. Pure: no I/O, safe to import anywhere. The server plans
// operations with it and interprets their results; the edge only executes them.
import type {
  NeighboursResult,
  Operation,
  OperationResult,
  StepRetry,
  TechnologyId,
} from "@atalaya/protocol";
import type { FirmwareCheck } from "./version";

/** What `redact` puts in place of a secret. A stored operation containing it must never be re-sent. */
export const REDACTED = "••••••";

/**
 * Every step a node may get twice is tried again after no reply: LoRa loses packets. 5 s apart,
 * up to 3 more times.
 */
// So a CLI line, a login or a request goes over the air at most 4 times: the edge sends it once per
// try. Enrollment sends each of its messages up to twice per try, 8 times at most. Without a retry
// (commands from older servers) a message goes out at most 4 times, and one that must not be
// repeated (`repeatable`) exactly once.
export const STEP_RETRY: StepRetry = { times: 3, delayMs: 5000 };

export type ConfigValue = string | number | boolean;
export type ConfigValues = Record<string, ConfigValue>;

/** How risky a change is. `dangerous` changes can strand a node and need typed confirmation. */
export type DangerLevel = "safe" | "caution" | "dangerous";

/** One setting, as the generated config form shows it. */
export interface ConfigFieldDescriptor {
  /** Stable id, e.g. `radio.freq`. */
  key: string;
  group: string;
  label: string;
  /** `regions`: region scope text (see regions.ts); `max` is the most regions, `maxLength` the longest name. */
  type: "text" | "number" | "boolean" | "select" | "regions";
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  options?: { value: string; label: string }[];
  help?: string;
  danger: DangerLevel;
  /** The node applies the change only after a reboot. */
  needsReboot?: boolean;
  /** Never read back or stored, e.g. passwords. It can only be set. */
  writeOnly?: boolean;
  /** Text that may be left empty (e.g. "none"). */
  allowEmpty?: boolean;
  /** Text chosen from the region names of this `regions` field, as the form offers them. */
  optionsFrom?: string;
}

/** What became of one field during a read. */
export type FieldStatus = "ok" | "unsupported" | "error" | "timeout" | "not_read";

export interface FieldReadState {
  status: FieldStatus;
  /** The node's reply, when it was not a value (e.g. an error message). */
  detail?: string;
}

export interface ConfigReadResult {
  values: ConfigValues;
  fields: Record<string, FieldReadState>;
  /** Firmware version string as the node reported it. */
  firmware?: string;
  /** The board, as the node named it. */
  board?: string;
  /** Every readable field has a value. */
  complete: boolean;
}

export interface ConfigChange {
  key: string;
  from: ConfigValue | undefined;
  to: ConfigValue;
}

/**
 * What became of one change. `applied`: set and read back as asked (write-only fields: set).
 * `mismatch`: set, but read back as something else. `unverified`: set, but the read-back failed.
 * `failed`: the node refused it or did not answer.
 */
export type ChangeOutcome = "applied" | "mismatch" | "unverified" | "failed";

export interface ApplyResult {
  outcomes: Record<string, { outcome: ChangeOutcome; detail?: string }>;
  /** What the verify step read back, to merge into the current snapshot. */
  verified: ConfigReadResult;
}

/** Common telemetry metrics; anything else goes in `extra`. */
export interface NormalizedTelemetry {
  batteryMv?: number;
  noiseFloor?: number;
  lastRssi?: number;
  lastSnr?: number;
  uptimeS?: number;
  txAirtimeS?: number;
  rxAirtimeS?: number;
  packetsRecv?: number;
  packetsSent?: number;
  txQueueLen?: number;
  errEvents?: number;
  /** From the node's own sensors, when it reports a temperature. */
  temperatureC?: number;
  extra: Record<string, unknown>;
}

export interface PlanContext {
  /**
   * What is managed. `node` (the default): one the radio reaches over the mesh, after a login.
   * `radio`: the radio itself, whose device runs the edge. It has other settings and needs no login.
   */
  product?: "node" | "radio";
  /** The node's firmware version, when known. Picks the CLI mapping for that version. */
  firmware?: string | null;
  /** The node's board, as it names itself, when known. Adds the settings only that board has. */
  board?: string | null;
}

export interface TechnologyCapabilities {
  cli: boolean;
  remoteConfig: boolean;
  telemetry: boolean;
  neighbours: boolean;
  reboot: boolean;
}

export interface TechnologyDefinition {
  id: TechnologyId;
  displayName: string;
  capabilities: TechnologyCapabilities;

  /** Firmware support, e.g. for repeaters and companion radios. */
  checkFirmware(product: "node" | "radio", version: string | null | undefined): FirmwareCheck;

  // Configuration model
  configFields(ctx?: PlanContext): ConfigFieldDescriptor[];

  // Planning (pure)
  /** A full read, or only `fields` (e.g. to re-read the ones that failed). */
  planConfigRead(ctx?: PlanContext & { fields?: string[] }): Operation[];
  /** `known`: the values on record, kept where the node only prints them less exactly. */
  parseConfigRead(
    operations: Operation[],
    results: OperationResult[],
    ctx?: PlanContext & { known?: ConfigValues },
  ): ConfigReadResult;
  diffConfig(current: ConfigValues, desired: ConfigValues, ctx?: PlanContext): ConfigChange[];
  /** Only the commands for changed fields. */
  planConfigApply(changes: ConfigChange[], current: ConfigValues, ctx?: PlanContext): Operation[];
  /** Re-reads only what changed. */
  planVerify(changes: ConfigChange[], ctx?: PlanContext): Operation[];
  /** One command: the apply operations, then the verify reads (one login). */
  planApplyAndVerify(changes: ConfigChange[], current: ConfigValues, ctx?: PlanContext): Operation[];
  /** Per-change outcomes of a `planApplyAndVerify` command. */
  interpretApply(
    changes: ConfigChange[],
    operations: Operation[],
    results: OperationResult[],
    ctx?: PlanContext,
  ): ApplyResult;
  /** Makes the node trust the radio; the password travels separately in `credential.set`. */
  planEnrol(): Operation[];

  // Telemetry
  planTelemetryCollect(ctx?: PlanContext): Operation[];
  normalizeTelemetry(operations: Operation[], results: OperationResult[]): NormalizedTelemetry;

  // Neighbors
  /**
   * Reads the node's neighbor table, from `offset` to resume a read that stopped part-way.
   * `paged: false` for an edge that cannot run the paged read: one reply's worth then.
   */
  planNeighboursCollect(ctx?: PlanContext & { offset?: number; paged?: boolean }): Operation[];
  /** The table a neighbors command read, or null when it read nothing. */
  normalizeNeighbours(operations: Operation[], results: OperationResult[]): NeighboursResult | null;

  // Safety
  /** Hides secrets before an operation is stored, audited or logged. */
  redact(op: Operation): Operation;
  /** Hides secrets in an operation's result (e.g. the reply to reading a password). */
  redactResult(op: Operation | undefined, result: OperationResult): OperationResult;
  classifyCli(command: string, ctx?: PlanContext): "read" | "write" | "dangerous";
  /**
   * Whether a CLI line changes who controls the node, or erases it: taking someone's access away in
   * Atalaya would not undo it, so only the owner may send it.
   */
  controlsNode(command: string): boolean;
  /**
   * Whether a step may be sent again after no reply. Not for a step whose first try may have
   * landed though no reply came, where a second would do harm (a reboot, an erase).
   */
  repeatable(op: Operation): boolean;
  /** Settings a CLI line may change, so they can be read again afterwards. */
  cliTouches(command: string, ctx?: PlanContext): string[];
}
