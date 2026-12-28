import { FIELDS } from "@atalaya/driver-meshcore";
import { describe, expect, it } from "vitest";
import { SETTINGS_TABS, tabOfAddress, tabOfGroup } from "@/lib/settings-tabs";

describe("Device Settings tabs", () => {
  it("have a place for every group of the MeshCore driver", () => {
    const placed: string[] = SETTINGS_TABS.flatMap((t) => [...t.groups]);
    expect([...new Set(FIELDS.map((f) => f.group))].filter((g) => !placed.includes(g))).toEqual([]);
  });

  it("show a group they do not know under General", () => {
    expect(tabOfGroup("Regions")).toBe("routing");
    expect(tabOfGroup("Something new")).toBe("general");
  });

  it("open from the address", () => {
    const open = (query: string) => tabOfAddress(new URLSearchParams(query));
    expect(open("tab=settings")).toBe("general");
    expect(open("tab=settings&section=radio")).toBe("radio");
    expect(open("tab=settings&section=nonsense")).toBe("general");
    expect(open("section=cli")).toBe("cli");
    expect(open("section=observer")).toBe("observer");
    // Links to a comparison from before there were tabs.
    expect(open("tab=settings&from=a&to=b")).toBe("history");
    expect(open("tab=settings&from=a&to=b&section=timing")).toBe("timing");
  });
});
