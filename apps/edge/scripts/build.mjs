// Bundles the edge (and the workspace packages it imports) into dist/main.js. Third-party
// packages (serialport has native bindings) stay external and are installed in the image.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

await build({
  entryPoints: [`${root}src/main.ts`],
  outfile: `${root}dist/main.js`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: true,
  plugins: [
    {
      name: "externalize-node-modules",
      setup(b) {
        // Bare specifiers are external, except our TypeScript workspace packages.
        b.onResolve({ filter: /^[^./]/ }, (args) =>
          args.path.startsWith("@atalaya/") ? undefined : { path: args.path, external: true },
        );
      },
    },
  ],
  logLevel: "info",
});
