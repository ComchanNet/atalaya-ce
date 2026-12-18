// Turning form input into typed config values, checked against the field descriptors. Pure, so the
// server validates exactly what the generated form describes.
import type { ConfigFieldDescriptor, ConfigValue, ConfigValues } from "./definition";
import { canonicalRegions, RegionTextError } from "./regions";

export interface CoerceResult {
  values: ConfigValues;
  /** Per field key, a message for the person editing. */
  errors: Record<string, string>;
}

/** One raw form value for a field. `undefined` means the field was not sent and is left alone. */
export function coerceValue(
  field: ConfigFieldDescriptor,
  raw: unknown,
): { value?: ConfigValue; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (field.type === "boolean") {
    if (typeof raw === "boolean") return { value: raw };
    const v = String(raw).trim().toLowerCase();
    if (["true", "on", "1", "yes"].includes(v)) return { value: true };
    if (["false", "off", "0", "no", ""].includes(v)) return { value: false };
    return { error: "Choose on or off." };
  }
  const text = String(raw).trim();
  if (field.type === "number") {
    if (text === "") return { error: "Enter a number." };
    const n = Number(text);
    if (!Number.isFinite(n)) return { error: "Enter a number." };
    if (field.min !== undefined && n < field.min) return { error: `At least ${field.min}${unit(field)}.` };
    if (field.max !== undefined && n > field.max) return { error: `At most ${field.max}${unit(field)}.` };
    if (field.step !== undefined && Number.isInteger(field.step) && !Number.isInteger(n))
      return { error: "Enter a whole number." };
    return { value: n };
  }
  if (field.type === "select") {
    const options = field.options ?? [];
    if (!options.some((o) => o.value === text)) return { error: "Choose one of the listed values." };
    // Numeric choices (e.g. bandwidths) are stored as numbers, like the values read from a node.
    const numeric = options.length > 0 && options.every((o) => Number.isFinite(Number(o.value)));
    return { value: numeric ? Number(text) : text };
  }
  if (field.type === "regions") {
    try {
      return {
        value: canonicalRegions(String(raw), {
          ...(field.max !== undefined ? { maxRegions: field.max } : {}),
          ...(field.maxLength !== undefined ? { maxName: field.maxLength } : {}),
        }),
      };
    } catch (err) {
      if (err instanceof RegionTextError) return { error: err.message };
      throw err;
    }
  }
  // Text: control characters would break the one-line CLI command.
  if ([...text].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))
    return { error: "Use a single line of plain text." };
  if (!field.writeOnly && !field.allowEmpty && text === "") return { error: "This cannot be empty." };
  if (field.maxLength !== undefined && [...text].length > field.maxLength)
    return { error: `At most ${field.maxLength} characters.` };
  return { value: text };
}

const unit = (f: ConfigFieldDescriptor) => (f.unit ? ` ${f.unit}` : "");

/**
 * Coerces the submitted fields. Fields not in `input` are left out of `values`, and so is a
 * write-only field left blank: blank means "keep it as it is".
 */
export function coerceConfig(fields: ConfigFieldDescriptor[], input: Record<string, unknown>): CoerceResult {
  const values: ConfigValues = {};
  const errors: Record<string, string> = {};
  for (const f of fields) {
    const raw = input[f.key];
    if (f.writeOnly && (raw === undefined || String(raw) === "")) continue;
    const { value, error } = coerceValue(f, raw);
    if (error) errors[f.key] = error;
    else if (value !== undefined) values[f.key] = value;
  }
  return { values, errors };
}

/** Same value, allowing for float noise in numbers read back from a node. */
export function sameConfigValue(a: ConfigValue | undefined, b: ConfigValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (typeof a === "number" || typeof b === "number") return Math.abs(Number(a) - Number(b)) < 1e-6;
  return a === b;
}
