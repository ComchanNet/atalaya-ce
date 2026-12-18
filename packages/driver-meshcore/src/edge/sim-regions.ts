// A simulated repeater's region scopes, answering `region …` CLI commands the way MeshCore
// firmware does (src/helpers/CommonCLI.cpp, RegionMap.cpp): in memory until `region save`, names
// matched by prefix with a leading "#" ignored, and the tree printed in at most 159 characters.

export interface SimRegion {
  id: number;
  name: string;
  /** 0: the root "*". */
  parent: number;
  deny: boolean;
}

export interface SimRegions {
  list: SimRegion[];
  rootDeny: boolean;
  home: number;
  /** The default scope's id, or null. */
  def: number | null;
  next: number;
}

const MAX = 32;
const REPLY_MAX = 159;

export function seedRegions(): SimRegions {
  return {
    list: [
      { id: 1, name: "west", parent: 0, deny: false },
      { id: 2, name: "bay", parent: 1, deny: false },
    ],
    rootDeny: false,
    home: 0,
    def: null,
    next: 3,
  };
}

export const cloneRegions = (s: SimRegions): SimRegions => ({ ...s, list: s.list.map((r) => ({ ...r })) });

const isNameChar = (c: string) => c === "-" || c === "$" || c === "#" || (c >= "0" && c <= "9") || c >= "A";
const bare = (n: string) => n.replace(/^#/, "");

const ROOT = { id: 0, name: "*", parent: 0, deny: false };

function find(s: SimRegions, name: string, prefix: boolean) {
  if (name === "*") return { ...ROOT, deny: s.rootDeny };
  const want = bare(name);
  const exact = s.list.find((r) => bare(r.name) === want);
  if (exact || !prefix) return exact;
  return s.list.filter((r) => bare(r.name).startsWith(want)).at(-1);
}

function put(s: SimRegions, name: string, parent: number): SimRegion | null {
  if (![...name].every(isNameChar)) return null;
  const existing = find(s, name, false);
  if (existing && "id" in existing && existing.id !== 0) {
    if (existing.id === parent) return null;
    const r = s.list.find((x) => x.id === existing.id)!;
    r.parent = parent;
    return r;
  }
  if (s.list.length >= MAX) return null;
  const r = { id: s.next++, name: name.slice(0, 30), parent, deny: true };
  s.list.push(r);
  return r;
}

function dump(s: SimRegions): string {
  let out = "";
  const walk = (id: number, name: string, deny: boolean, indent: number) => {
    out += `${" ".repeat(indent)}${bare(name)}${id === s.home ? "^" : ""}${deny ? "" : " F"}\n`;
    for (const r of s.list.filter((x) => x.parent === id && x.id !== 0))
      walk(r.id, r.name, r.deny, indent + 1);
  };
  walk(0, "*", s.rootDeny, 0);
  return out.slice(0, REPLY_MAX);
}

/** The reply to a `region …` command. `save` stores the regions as they are now. */
export function regionCli(s: SimRegions, command: string, save: () => void): string {
  const parts = command.trim().split(/\s+/).slice(0, 4);
  const [, sub, a, b] = parts;
  if (parts.length === 1) return dump(s);
  const named = (prefix = true) => (a ? find(s, a, prefix) : undefined);
  switch (sub) {
    case "save":
      save();
      return "OK";
    case "put": {
      if (!a) break;
      const parent = b ? find(s, b, true) : ROOT;
      if (!parent) return "Err - unknown parent";
      const r = put(s, a, parent.id);
      if (!r) return "Err - unable to put";
      r.deny = false;
      return "OK - (flood allowed)";
    }
    case "remove": {
      if (!a) break;
      const r = named(false);
      if (!r || r.id === 0) return "Err - not found";
      if (s.list.some((x) => x.parent === r.id)) return "Err - not empty";
      s.list = s.list.filter((x) => x.id !== r.id);
      if (s.home === r.id) s.home = 0;
      return "OK";
    }
    case "allowf":
    case "denyf": {
      if (!a) break;
      const r = named();
      if (!r) return "Err - unknown region";
      if (r.id === 0) s.rootDeny = sub === "denyf";
      else s.list.find((x) => x.id === r.id)!.deny = sub === "denyf";
      return "OK";
    }
    case "get": {
      if (!a) break;
      const r = named();
      if (!r) return "Err - unknown region";
      const parent = s.list.find((x) => x.id === r.parent);
      return parent ? ` ${r.name} (${parent.name}) ${r.deny ? "" : "F"}` : ` ${r.name} ${r.deny ? "" : "F"}`;
    }
    case "home": {
      if (!a) return ` home is ${s.list.find((x) => x.id === s.home)?.name ?? "*"}`;
      const r = named();
      if (!r) return "Err - unknown region";
      s.home = r.id;
      return ` home is now ${r.name}`;
    }
    case "default": {
      if (!a) return ` default scope is ${s.list.find((x) => x.id === s.def)?.name ?? "<null>"}`;
      if (a === "<null>") {
        s.def = null;
        save();
        return " default scope is now <null>";
      }
      const r = (named() as SimRegion | undefined) ?? put(s, a, 0);
      if (!r || r.id === 0) return "Err - region table full";
      s.list.find((x) => x.id === r.id)!.deny = false;
      s.def = r.id;
      save();
      return ` default scope is now ${r.name}`;
    }
    case "list": {
      if (a !== "allowed" && a !== "denied") return "Err - use 'allowed' or 'denied'";
      const names = s.list.filter((r) => r.deny === (a === "denied")).map((r) => r.name);
      return names.length ? names.join(",").slice(0, REPLY_MAX) : "-none-";
    }
  }
  return "Err - ??";
}
