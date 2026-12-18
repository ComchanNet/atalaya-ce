// Region scopes on a MeshCore repeater (firmware v1.10 on): reading the `region` tree and the
// commands that turn one tree into another. Pure.
//
// The repeater keeps regions in memory until `region save`. `region put <name> [parent]` adds a
// region or moves it, and always leaves it allowing floods; `allowf`/`denyf` set that, `home` picks
// the home region ("*" for none) and `remove` takes out a region with no children.
import {
  flattenRegions,
  parseRegions,
  REGION_ROOT,
  type FlatRegion,
  type RegionTree,
} from "@atalaya/driver-core";

/** The repeater writes at most this many characters in one reply, and cuts the rest silently. */
export const REPLY_MAX = 159;
export const MAX_REGIONS = 32;
export const MAX_REGION_NAME = 30;
/** Above this, a change does not fit in one command; make it in steps. */
export const MAX_REGION_COMMANDS = 80;

export class RegionReplyError extends Error {}

/** The tree from a `region` reply. Throws RegionReplyError when the reply was cut short. */
export function regionsFromReply(reply: string): RegionTree {
  if (reply.length >= REPLY_MAX)
    throw new RegionReplyError(
      `The repeater's region list is longer than one reply (${REPLY_MAX} characters), so it cannot be read in full. Remove regions with the CLI to manage them here.`,
    );
  return parseRegions(reply);
}

/** The default scope from a `region default` reply, "" for none. */
export function defaultScopeFromReply(reply: string): string {
  const m = reply.match(/default scope is (?:now )?(\S+)/);
  if (!m) throw new Error(`expected "default scope is …", got "${reply.trim().slice(0, 60)}"`);
  return m[1] === "<null>" ? "" : m[1]!.replace(/^#/, "");
}

/**
 * The commands that make `from` into `to`, then `region save`. Parents are placed before their
 * children and regions are removed children first, so no step leaves the tree broken; regions
 * whose whole branch goes are removed first, to make room under the repeater's limit.
 */
export function regionCommands(from: RegionTree, to: RegionTree): string[] {
  const was = new Map(flattenRegions(from).map((r) => [r.name, r]));
  const wanted = flattenRegions(to);
  const want = new Map(wanted.map((r) => [r.name, r]));
  const cmds: string[] = [];

  // Children before parents.
  const gone = [...was.values()].filter((r) => !want.has(r.name)).sort((a, b) => b.depth - a.depth);
  const branchGone = (r: FlatRegion): boolean =>
    [...was.values()].filter((c) => c.parent === r.name).every((c) => !want.has(c.name) && branchGone(c));
  const early = gone.filter(branchGone);
  const late = gone.filter((r) => !early.includes(r));

  let home = from.home;
  if (early.some((r) => r.name === home)) {
    cmds.push(`region home ${REGION_ROOT}`);
    home = REGION_ROOT;
  }
  for (const r of early) cmds.push(`region remove ${r.name}`);

  // `put` leaves a region allowing floods.
  const floods = new Map([...was.values()].map((r) => [r.name, r.floods]));
  for (const r of wanted) {
    const before = was.get(r.name);
    if (before && before.parent === r.parent) continue;
    cmds.push(r.parent === REGION_ROOT ? `region put ${r.name}` : `region put ${r.name} ${r.parent}`);
    floods.set(r.name, true);
  }
  if (from.floods !== to.floods) cmds.push(`region ${to.floods ? "allowf" : "denyf"} ${REGION_ROOT}`);
  for (const r of wanted)
    if (floods.get(r.name) !== r.floods) cmds.push(`region ${r.floods ? "allowf" : "denyf"} ${r.name}`);

  if (home !== to.home) cmds.push(`region home ${to.home}`);
  for (const r of late) cmds.push(`region remove ${r.name}`);

  if (!cmds.length) return [];
  if (cmds.length > MAX_REGION_COMMANDS)
    throw new Error(
      `That is ${cmds.length} region commands, more than one change can send (${MAX_REGION_COMMANDS}). Make it in smaller steps.`,
    );
  return [...cmds, "region save"];
}
