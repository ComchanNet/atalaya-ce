import { describe, expect, it } from "vitest";
import { coerceConfig, coerceValue, sameConfigValue, type ConfigFieldDescriptor } from "../src";

const field = (
  f: Partial<ConfigFieldDescriptor> & Pick<ConfigFieldDescriptor, "type">,
): ConfigFieldDescriptor => ({
  key: "k",
  group: "g",
  label: "L",
  danger: "safe",
  ...f,
});

describe("config values from a form", () => {
  it("coerces numbers within limits", () => {
    const f = field({ type: "number", min: 1, max: 30, unit: "dBm", step: 1 });
    expect(coerceValue(f, "22")).toEqual({ value: 22 });
    expect(coerceValue(f, "31")).toEqual({ error: "At most 30 dBm." });
    expect(coerceValue(f, "2.5")).toEqual({ error: "Enter a whole number." });
    expect(coerceValue(f, "abc")).toEqual({ error: "Enter a number." });
    expect(coerceValue(field({ type: "number", step: 0.001 }), "910.525")).toEqual({ value: 910.525 });
  });

  it("coerces booleans, selects and text", () => {
    expect(coerceValue(field({ type: "boolean" }), "on")).toEqual({ value: true });
    expect(coerceValue(field({ type: "boolean" }), "")).toEqual({ value: false });
    const sel = field({ type: "select", options: [{ value: "62.5", label: "62.5 kHz" }] });
    expect(coerceValue(sel, "62.5")).toEqual({ value: 62.5 });
    const named = field({ type: "select", options: [{ value: "eu", label: "EU" }] });
    expect(coerceValue(named, "eu")).toEqual({ value: "eu" });
    expect(coerceValue(sel, "63")).toEqual({ error: "Choose one of the listed values." });
    const t = field({ type: "text", maxLength: 5 });
    expect(coerceValue(t, " abc ")).toEqual({ value: "abc" });
    expect(coerceValue(t, "abcdef")).toEqual({ error: "At most 5 characters." });
    expect(coerceValue(t, "a\nb")).toEqual({ error: "Use a single line of plain text." });
    expect(coerceValue(t, "")).toEqual({ error: "This cannot be empty." });
  });

  it("leaves out fields not sent, and blank write-only fields", () => {
    const fields = [
      field({ key: "name", type: "text" }),
      field({ key: "tx", type: "number" }),
      field({ key: "pw", type: "text", writeOnly: true }),
    ];
    expect(coerceConfig(fields, { name: "N", pw: "" })).toEqual({ values: { name: "N" }, errors: {} });
    expect(coerceConfig(fields, { tx: "x", pw: "secret" })).toEqual({
      values: { pw: "secret" },
      errors: { tx: "Enter a number." },
    });
  });

  it("compares numbers with float tolerance", () => {
    expect(sameConfigValue(910.525, 910.5250000001)).toBe(true);
    expect(sameConfigValue("a", "b")).toBe(false);
    expect(sameConfigValue(undefined, undefined)).toBe(true);
  });
});
