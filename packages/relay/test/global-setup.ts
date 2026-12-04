import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestProject } from "vitest/node";

const PORT = 8799;
export const TEST_PASSPHRASE = "integration-test-passphrase";

declare module "vitest" {
  export interface ProvidedContext {
    relayUrl: string;
    passphrase: string;
  }
}

let child: ChildProcess | undefined;
let stateDir: string | undefined;

/** Runs the real relay under `wrangler dev` with fresh state for the relay tests. */
export async function setup(project: TestProject) {
  const root = resolve(import.meta.dirname, "../../..");
  const relayDir = resolve(import.meta.dirname, "..");
  execFileSync("npx", ["tsc", "-b", "packages/page"], { cwd: root, stdio: "inherit" });

  stateDir = mkdtempSync(join(tmpdir(), "tabwire-relay-test-"));
  const envFile = join(stateDir, "test.env");
  writeFileSync(envFile, `OWNER_PASSPHRASE=${TEST_PASSPHRASE}\n`);

  child = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--persist-to", join(stateDir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false"],
    { cwd: relayDir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } },
  );
  let log = "";
  child.stdout?.on("data", (d) => (log += d));
  child.stderr?.on("data", (d) => (log += d));

  const url = `http://localhost:${PORT}`;
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      const res = await fetch(`${url}/v1/info`);
      if (res.ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }

  project.provide("relayUrl", url);
  project.provide("passphrase", TEST_PASSPHRASE);
}

export async function teardown() {
  child?.kill("SIGTERM");
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
}
