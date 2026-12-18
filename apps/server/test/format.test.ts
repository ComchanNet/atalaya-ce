import { describe, expect, it } from "vitest";
import { atStep } from "@/lib/format";

describe("atStep", () => {
  it("shows a number only as precisely as its field's step", () => {
    // A repeater reports its frequency as a float32.
    expect(atStep(910.5250244, 0.001)).toBe("910.525");
    expect(atStep(12.3456789, 0.000001)).toBe("12.345679");
    expect(atStep(62.5, 0.5)).toBe("62.5");
    expect(atStep(22, 1)).toBe("22");
  });

  it("leaves a number alone without a step", () => {
    expect(atStep(910.5250244, undefined)).toBe("910.5250244");
    expect(atStep(Number.NaN, 0.001)).toBe("NaN");
  });
});
