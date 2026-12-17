// Turbopack loads serverExternalPackages through hashed aliases in .next/node_modules that are
// symlinks into the build machine's pnpm store. After `pnpm deploy` the store layout differs, so
// re-point each alias at the deployed node_modules/<package>.
// Usage: node relink-externals.mjs <builtNextDir> <deployDir>   (deployDir/.next is a copy of builtNextDir)
import { lstat, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

const builtNext = process.argv[2];
const out = process.argv[3];
const aliasRoot = join(out, ".next", "node_modules");

async function* links(dir) {
  for (const entry of await readdir(dir)) {
    const p = join(dir, entry);
    const s = await lstat(p);
    if (s.isSymbolicLink()) yield p;
    else if (s.isDirectory()) yield* links(p);
  }
}

let count = 0;
try {
  await stat(aliasRoot);
} catch {
  console.log("no external aliases to relink");
  process.exit(0);
}
for await (const link of links(aliasRoot)) {
  // Resolve against the original build output, where the relative link still points somewhere.
  const target = await realpath(join(builtNext, relative(join(out, ".next"), link)));
  const pkg = target.slice(target.lastIndexOf("/node_modules/") + "/node_modules/".length);
  const deployed = join(out, "node_modules", pkg);
  await stat(join(deployed, "package.json")); // fails the build if the package was not deployed
  await rm(link);
  await symlink(relative(dirname(link), deployed), link);
  console.log(`${relative(aliasRoot, link)} -> node_modules/${pkg}`);
  count++;
}
console.log(`relinked ${count} external module alias(es)`);
