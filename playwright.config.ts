import { join } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { DEMO, RELAY, TABWIRE_HOME } from "./e2e/env";

/**
 * The browser end-to-end tests: the demo app in a real browser, connected
 * through the real connect dialog and passphrase popup to `tabwire-relay dev`
 * (the bundle users download), with an MCP client calling its tools. The client
 * signs in as a pre-registered test client (packages/relay/test/test-clients.mjs).
 */
export default defineConfig({
  testDir: "e2e",
  // Every test talks to the same app on the same relay, and calls go to the
  // app's most recently active tab: one test at a time.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: process.env.CI ? "github" : "list",
  use: { baseURL: DEMO, trace: "retain-on-failure" },
  projects: [
    { name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: [
    {
      command: `npm run build -w tabwire-relay && node -e "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })" "${TABWIRE_HOME}" && node packages/relay/test/test-clients.mjs "${join(TABWIRE_HOME, "dev-state")}" tabwire-relay-dev-oauth && node packages/cli/dist/cli.js dev --port ${new URL(RELAY).port}`,
      url: `${RELAY}/v1/info`,
      env: { TABWIRE_HOME, NO_COLOR: "1" },
      timeout: 120_000,
      reuseExistingServer: false,
    },
    {
      command: `npx tsc -b packages/page && cd examples/demo && npx vite --port ${new URL(DEMO).port} --strictPort --bypass-lock`,
      url: DEMO,
      timeout: 120_000,
      reuseExistingServer: false,
    },
  ],
});
