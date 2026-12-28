/** The tabs of a repeater's or a device's settings, each with the driver's field groups it shows. */
export const SETTINGS_TABS = [
  { key: "general", label: "General", groups: ["Identity", "Power", "Access", "Device", "Wi-Fi"] },
  { key: "radio", label: "Radio", groups: ["Radio"] },
  { key: "routing", label: "Routing", groups: ["Routing & adverts", "Regions"] },
  { key: "timing", label: "Timing", groups: ["Timing"] },
  { key: "history", label: "History", groups: [] },
  { key: "observer", label: "Observer", groups: [] },
  { key: "cli", label: "CLI", groups: [] },
] as const satisfies readonly { key: string; label: string; groups: readonly string[] }[];

export type SettingsTab = (typeof SETTINGS_TABS)[number]["key"];

/** The tab a field group is on. One no tab names goes to General, so it is never hidden. */
export function tabOfGroup(group: string): SettingsTab {
  return SETTINGS_TABS.find((t) => (t.groups as readonly string[]).includes(group))?.key ?? "general";
}

/** The tab the page's address asks for: `section`, or History for a comparison made without it. */
export function tabOfAddress(params: Pick<URLSearchParams, "get" | "has">): SettingsTab {
  const asked = params.get("section");
  if (asked === null && (params.has("from") || params.has("to"))) return "history";
  return SETTINGS_TABS.find((t) => t.key === asked)?.key ?? "general";
}
