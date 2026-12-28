import { describe, expect, it } from "vitest";
import { describeContacts } from "@/lib/radio-contacts";

describe("describeContacts", () => {
  it("describes a radio that follows the policy", () => {
    expect(
      describeContacts({ max: 510, autoAdd: ["repeater"], overwriteOldest: true, policy: "applied" }),
    ).toEqual({
      ok: true,
      text: "Contacts: adds repeaters only, and replaces the oldest when full (up to 510).",
    });
  });

  it("leaves a device's own choice alone", () => {
    expect(describeContacts({ autoAdd: ["repeater", "companion"], policy: "device" })).toEqual({
      ok: true,
      text: "Contacts: adds repeaters and companions only. Set on the device.",
    });
  });

  it("says why a radio does not", () => {
    expect(
      describeContacts({ autoAdd: ["companion", "repeater", "room", "sensor"], policy: "unsupported" }),
    ).toEqual({
      ok: false,
      text: "Contacts: adds every node it hears. This firmware cannot be limited to repeaters; update it to let the edge do so.",
    });
    expect(
      describeContacts({
        autoAdd: ["repeater", "room"],
        overwriteOldest: false,
        policy: "failed",
        error: "The radio did not answer.",
      }).text,
    ).toBe(
      "Contacts: adds repeaters and room servers only, and ignores new ones when full. The edge could not set repeaters only: The radio did not answer.",
    );
  });
});
