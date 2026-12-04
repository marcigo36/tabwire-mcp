import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "collections", include: ["packages/collections/test/**/*.test.ts"] } },
      { test: { name: "page", include: ["packages/page/test/**/*.test.ts"], environment: "happy-dom" } },
      {
        test: {
          name: "relay",
          include: ["packages/relay/test/**/*.test.ts"],
          globalSetup: ["packages/relay/test/global-setup.ts"],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
});
