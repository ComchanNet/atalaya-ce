import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { expect, it } from "vitest";

it.each(["../src/index.ts", "../src/web-serial.ts"])(
  "%s runs in a browser: nothing of Node's in it",
  async (entry) => {
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      logLevel: "silent",
    });
    expect(outputFiles[0]!.text).not.toMatch(/\bBuffer\.|\bprocess\.|setImmediate/);
  },
);
