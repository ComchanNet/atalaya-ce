// Bundles server.ts (and the workspace packages it imports) into dist/server.js.
// Third-party packages stay external and are installed in the image.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: [`${root}server.ts`],
  outfile: `${root}dist/server.js`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  alias: { "@": `${root}src` },
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  plugins: [
    {
      name: "externalize-node-modules",
      setup(b) {
        // Bare specifiers are external, except our TypeScript workspace packages.
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("@atalaya/") || args.path.startsWith("@/")) return undefined;
          return { path: args.path, external: true };
        });
      },
    },
  ],
  logLevel: "info",
});
