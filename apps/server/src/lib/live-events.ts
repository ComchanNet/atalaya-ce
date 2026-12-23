// What the server tells an open page, and which pages care.

export interface UserEvent {
  /**
   * `heard`: a radio heard nodes; `repeaterIds` are the managed ones among them. `notification`: the
   * person has a new one.
   */
  kind: "edge" | "radio" | "command" | "repeater" | "property" | "heard" | "notification";
  id: string;
  edgeId?: string;
  /** On `command`: the repeater it is for, if any. */
  repeaterId?: string | null;
  repeaterIds?: string[];
}

/** Whether the page at `path` shows something this event is about. */
export function concerns(event: UserEvent, path: string): boolean {
  const [, section, id] = /^\/(repeaters|edges)\/([0-9a-f-]{36})/.exec(path) ?? [];
  switch (event.kind) {
    case "notification":
      return false; // the bell takes it
    case "heard":
      if (section === "edges") return event.edgeId === id;
      if (section === "repeaters") return !!event.repeaterIds?.includes(id!);
      return !!event.repeaterIds?.length;
    case "command":
      if (section === "edges") return event.edgeId === id;
      // Without a repeater it is the radio's own, such as asking for its contacts.
      return section === "repeaters" && event.repeaterId === id;
    case "repeater":
      return section !== "repeaters" || event.id === id;
    default:
      return true; // the menu on every page shows edges and radios
  }
}
