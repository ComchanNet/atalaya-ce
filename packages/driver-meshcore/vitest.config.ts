import { defineConfig } from "vitest/config";

export default defineConfig({
  // The runtime tests talk to the simulated radio with realistic delays over the air.
  test: { testTimeout: 30_000 },
});
