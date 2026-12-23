import { defineConfig, devices } from "@playwright/test";

/**
 * The production build in a real browser, against its own database, Redis and an edge with a
 * simulated radio. Build first: `pnpm build && pnpm --filter @atalaya/server e2e`.
 */
export default defineConfig({
  testDir: "e2e",
  // One story, in order, on one server.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { ...devices["Desktop Chrome"], locale: "en-GB", trace: "retain-on-failure" },
});
