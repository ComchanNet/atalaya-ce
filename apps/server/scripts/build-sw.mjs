// Bundles the push service worker (sw/push-sw.ts) to public/push-sw.js, served from the site's
// root so it can control every page.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: [`${root}sw/push-sw.ts`],
  outfile: `${root}public/push-sw.js`,
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2020",
  minify: true,
  legalComments: "none",
  logLevel: "warning",
});
