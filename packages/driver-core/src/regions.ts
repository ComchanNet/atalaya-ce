// Region scopes: a tree of named regions under the root "*", each allowing or denying floods, with
// one home. Written as text the way a MeshCore repeater prints it: one region a line, indented one
// space a level under its parent, "^" after the home region's name and " F" when it allows floods.
//
//   *^ F
//    Europe F
//     UK F
//    Africa
//
// The canonical form lists siblings by name, so two texts describe the same tree exactly when the
// canonical texts are equal. Pure.

export const REGION_ROOT = "*";
/** A region name: letters, digits, "-" and "_", optionally starting with "$" (a private scope). */
export const REGION_NAME = /^\$?[A-Za-z0-9_-]+$/;

export interface Region {
  name: string;
  /** Allows flood packets scoped to it. */
  floods: boolean;
  children: Region[];
}

export interface RegionTree {
  /** The root "*": packets with no scope. */
  floods: boolean;
  children: Region[];
  /** The home region's name, or "*". */
  home: string;
}

export interface FlatRegion {
  name: string;
  /** "*" for a region at the top. */
  parent: string;
  floods: boolean;
  depth: number;
}

export class RegionTextError extends Error {}

const LINE = /^( *)(\*|#?[^\s^]+)(\^)?(?: (F))?\s*$/;

/** Reads region text. Throws RegionTextError, with the line, for anything it cannot use. */
export function parseRegions(
  text: string,
  limits: { maxRegions?: number; maxName?: number } = {},
): RegionTree {
  const tree: RegionTree = { floods: true, children: [], home: REGION_ROOT };
  const lines = text.replace(/\r/g, "").split("\n");
  // The parent at each depth; depth 0 is the root.
  const stack: (RegionTree | Region)[] = [tree];
  const seen = new Set<string>();
  let homes = 0;
  let rootSeen = false;
  lines.forEach((raw, i) => {
    if (!raw.trim()) return;
    const where = `Line ${i + 1}`;
    const m = raw.match(LINE);
    if (!m) throw new RegionTextError(`${where}: expected a name, then "^" for home and "F" for floods.`);
    const depth = m[1]!.length;
    const name = m[2]!.replace(/^#/, "");
    const floods = m[4] === "F";
    if (m[3]) {
      homes++;
      tree.home = name;
    }
    if (name === REGION_ROOT) {
      if (depth !== 0 || rootSeen) throw new RegionTextError(`${where}: "*" is the root and comes first.`);
      rootSeen = true;
      tree.floods = floods;
      return;
    }
    // Without a root line, regions start at the left edge.
    const level = rootSeen ? depth : depth + 1;
    if (level < 1) throw new RegionTextError(`${where}: indent regions under "*".`);
    if (level > stack.length)
      throw new RegionTextError(`${where}: indented more than one level under its parent.`);
    if (!REGION_NAME.test(name))
      throw new RegionTextError(
        `${where}: "${name}" can use letters, digits, "-" and "_", and start with "$".`,
      );
    if (name.length > (limits.maxName ?? 30))
      throw new RegionTextError(`${where}: "${name}" is longer than ${limits.maxName ?? 30} characters.`);
    if (seen.has(name)) throw new RegionTextError(`${where}: "${name}" is listed twice.`);
    seen.add(name);
    const region: Region = { name, floods, children: [] };
    stack.length = level;
    stack[level - 1]!.children.push(region);
    stack.push(region);
  });
  if (homes > 1) throw new RegionTextError("Only one region can be home.");
  if (limits.maxRegions !== undefined && seen.size > limits.maxRegions)
    throw new RegionTextError(`A repeater holds at most ${limits.maxRegions} regions.`);
  return tree;
}

/** Canonical text: root first, siblings by name. */
export function formatRegions(tree: RegionTree): string {
  const out: string[] = [line(REGION_ROOT, 0, tree.home === REGION_ROOT, tree.floods)];
  const walk = (rs: Region[], depth: number) => {
    for (const r of sorted(rs)) {
      out.push(line(r.name, depth, tree.home === r.name, r.floods));
      walk(r.children, depth + 1);
    }
  };
  walk(tree.children, 1);
  return out.join("\n");
}

const line = (name: string, depth: number, home: boolean, floods: boolean) =>
  `${" ".repeat(depth)}${name}${home ? "^" : ""}${floods ? " F" : ""}`;

const sorted = (rs: Region[]) => [...rs].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** The canonical text of region text. Throws like `parseRegions`. */
export function canonicalRegions(text: string, limits?: { maxRegions?: number; maxName?: number }): string {
  return formatRegions(parseRegions(text, limits));
}

/** Every region with its parent, parents before children. */
export function flattenRegions(tree: RegionTree): FlatRegion[] {
  const out: FlatRegion[] = [];
  const walk = (rs: Region[], parent: string, depth: number) => {
    for (const r of sorted(rs)) {
      out.push({ name: r.name, parent, floods: r.floods, depth });
      walk(r.children, r.name, depth + 1);
    }
  };
  walk(tree.children, REGION_ROOT, 1);
  return out;
}

/** A short description, e.g. "3 regions · home UK". */
export function describeRegions(text: string): string {
  try {
    const tree = parseRegions(text);
    const n = flattenRegions(tree).length;
    const count = n === 0 ? "No regions" : `${n} region${n === 1 ? "" : "s"}`;
    return tree.home === REGION_ROOT ? count : `${count} · home ${tree.home}`;
  } catch {
    return "Region list";
  }
}

/** What changes between two region texts, in words: for a person reviewing the change. */
export function describeRegionChanges(fromText: string, toText: string): string[] {
  let from: RegionTree, to: RegionTree;
  try {
    from = parseRegions(fromText);
    to = parseRegions(toText);
  } catch {
    return [];
  }
  const was = new Map(flattenRegions(from).map((r) => [r.name, r]));
  const now = flattenRegions(to);
  const under = (parent: string) => (parent === REGION_ROOT ? "at the top" : `under ${parent}`);
  const floods = (r: { floods: boolean }) => (r.floods ? "allowing floods" : "denying floods");
  const out: string[] = [];
  for (const r of now) {
    const before = was.get(r.name);
    if (!before) out.push(`Add ${r.name} ${under(r.parent)}, ${floods(r)}`);
    else {
      if (before.parent !== r.parent) out.push(`Move ${r.name} ${under(r.parent)}`);
      if (before.floods !== r.floods) out.push(`${r.floods ? "Allow" : "Deny"} floods in ${r.name}`);
    }
  }
  const kept = new Set(now.map((r) => r.name));
  for (const r of was.values()) if (!kept.has(r.name)) out.push(`Remove ${r.name}`);
  if (from.floods !== to.floods) out.push(`${to.floods ? "Allow" : "Deny"} floods with no scope`);
  if (from.home !== to.home) out.push(to.home === REGION_ROOT ? "No home region" : `Make ${to.home} home`);
  return out;
}
