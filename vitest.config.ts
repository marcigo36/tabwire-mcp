import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "collections", include: ["packages/collections/test/**/*.test.ts"] } },
      { test: { name: "page", include: ["packages/page/test/**/*.test.ts"], environment: "happy-dom" } },
      { test: { name: "cli", include: ["packages/cli/test/**/*.test.ts"], globalSetup: ["packages/cli/test/global-setup.ts"], hookTimeout: 120_000 } },
      {
        test: {
          name: "relay",
          include: ["packages/relay/test/**/*.test.ts"],
          globalSetup: ["packages/relay/test/global-setup.ts"],
          // Some files start their own wrangler dev; several starting at once can time out.
          fileParallelism: false,
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
