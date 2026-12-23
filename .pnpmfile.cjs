// pnpm hooks, applied when the lockfile is resolved.
//
// better-auth lists drizzle-kit and vitest as optional peer dependencies (for its CLI and test
// helpers, which Atalaya does not use). Both are in this workspace as dev dependencies, so pnpm
// linked them to better-auth, and `pnpm deploy --prod` then copied them, with esbuild, vite and
// tsx, into the server image. Dropping the two peers keeps build and test tools out of production.
// The same goes for next and Playwright.
const DROP_PEERS = { "better-auth": ["drizzle-kit", "vitest"], next: ["@playwright/test"] };

function readPackage(pkg) {
  for (const name of DROP_PEERS[pkg.name] ?? []) {
    if (pkg.peerDependencies) delete pkg.peerDependencies[name];
    if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[name];
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
