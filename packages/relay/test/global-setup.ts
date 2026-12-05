import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestProject } from "vitest/node";
import { startRelay, type RunningRelay } from "./relay-process";

const PORT = 8799;
export const TEST_PASSPHRASE = "integration-test-passphrase";

declare module "vitest" {
  export interface ProvidedContext {
    relayUrl: string;
    passphrase: string;
  }
}

let relay: RunningRelay | undefined;
let stateDir: string | undefined;

/** Runs the real relay under `wrangler dev` with fresh state for the relay tests. */
export async function setup(project: TestProject) {
  const root = resolve(import.meta.dirname, "../../..");
  execFileSync("npx", ["tsc", "-b", "packages/page"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });

  stateDir = mkdtempSync(join(tmpdir(), "tabwire-relay-test-"));
  relay = await startRelay(PORT, TEST_PASSPHRASE, stateDir);
  project.provide("relayUrl", relay.url);
  project.provide("passphrase", TEST_PASSPHRASE);
}

export async function teardown() {
  await relay?.stop();
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
}
