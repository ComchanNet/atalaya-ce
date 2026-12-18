import { describe, expect, it } from "vitest";
import {
  canonicalRegions,
  coerceValue,
  describeRegionChanges,
  describeRegions,
  flattenRegions,
  parseRegions,
  type ConfigFieldDescriptor,
} from "../src";

// Shaped like a repeater's reply to `region`: siblings in the order they were added.
const DUMP = "*^ F\n eu F\n  uk F\n   london F\n   leeds\n  fr F\n af\n";

describe("region text", () => {
  it("reads a repeater's tree: indent for parent, ^ for home, F for floods", () => {
    const tree = parseRegions(DUMP);
    expect(tree.home).toBe("*");
    expect(tree.floods).toBe(true);
    expect(flattenRegions(tree)).toEqual([
      { name: "af", parent: "*", floods: false, depth: 1 },
      { name: "eu", parent: "*", floods: true, depth: 1 },
      { name: "fr", parent: "eu", floods: true, depth: 2 },
      { name: "uk", parent: "eu", floods: true, depth: 2 },
      { name: "leeds", parent: "uk", floods: false, depth: 3 },
      { name: "london", parent: "uk", floods: true, depth: 3 },
    ]);
  });

  it("writes one canonical text for the same tree, whatever the order or hashes", () => {
    const a = canonicalRegions(DUMP);
    const b = canonicalRegions("* F\n af\n #eu F\n  fr F\n  uk^ F\n   leeds\n   london F");
    expect(a).toBe("*^ F\n af\n eu F\n  fr F\n  uk F\n   leeds\n   london F");
    expect(b).toBe("* F\n af\n eu F\n  fr F\n  uk^ F\n   leeds\n   london F");
    expect(canonicalRegions(a)).toBe(a);
    // Without the root line, regions start at the left edge.
    expect(canonicalRegions("eu F\n uk")).toBe("*^ F\n eu F\n  uk");
    // Home is the root unless a region is marked, and the root shows it like a repeater does.
    expect(canonicalRegions("*")).toBe("*^");
  });

  it("refuses what a repeater could not hold", () => {
    expect(() => parseRegions("* F\n eu F\n   uk F")).toThrow(/more than one level/);
    expect(() => parseRegions("* F\n eu F\n eu")).toThrow(/listed twice/);
    expect(() => parseRegions("* F\n e.u F")).toThrow(/letters, digits/);
    expect(() => parseRegions("* F\n eu^ F\n uk^")).toThrow(/one region can be home/);
    expect(() => parseRegions("* F\n  *")).toThrow(/root/);
    expect(() => parseRegions(`* F\n ${"x".repeat(31)}`)).toThrow(/longer than 30/);
    expect(() => parseRegions("* F\n a\n b\n c", { maxRegions: 2 })).toThrow(/at most 2 regions/);
  });

  it("sums a tree up in a few words", () => {
    expect(describeRegions(DUMP)).toBe("6 regions");
    expect(describeRegions("* F\n uk^ F")).toBe("1 region · home uk");
    expect(describeRegions("* F")).toBe("No regions");
  });

  it("puts a change into words", () => {
    expect(describeRegionChanges(DUMP, "* F\n eu F\n  uk^ F\n   leeds F\n fr\n nz F")).toEqual([
      // In tree order.
      "Allow floods in leeds",
      "Move fr at the top",
      "Deny floods in fr",
      "Add nz at the top, allowing floods",
      "Remove af",
      "Remove london",
      "Make uk home",
    ]);
    expect(describeRegionChanges(DUMP, DUMP)).toEqual([]);
  });

  it("checks a form's region text and stores it canonically", () => {
    const field: ConfigFieldDescriptor = {
      key: "regions",
      group: "Regions",
      label: "Region scopes",
      type: "regions",
      max: 32,
      maxLength: 30,
      danger: "caution",
    };
    expect(coerceValue(field, "* F\n b\n a F")).toEqual({ value: "*^ F\n a F\n b" });
    expect(coerceValue(field, "* F\n a b c")).toMatchObject({ error: expect.stringMatching(/Line 2/) });
    const blank: ConfigFieldDescriptor = { ...field, type: "text", allowEmpty: true };
    expect(coerceValue(blank, "")).toEqual({ value: "" });
  });
});
