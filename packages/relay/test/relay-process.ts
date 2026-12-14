import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseJsonc } from "../../../scripts/jsonc.mjs";
import { seedTestClients } from "./test-clients.mjs";

export interface RunningRelay {
  url: string;
  /** The Worker version id it runs as, new at every start like at every deploy: codes are tied to it. */
  version: string;
  stop(): Promise<void>;
}

/** Runs the relay under `wrangler dev` with the given passphrase, keeping state in `stateDir`. */
export async function startRelay(port: number, passphrase: string, stateDir: string): Promise<RunningRelay> {
  const relayDir = resolve(import.meta.dirname, "..");
  const envFile = join(stateDir, `relay-${port}.env`);
  writeFileSync(envFile, `OWNER_PASSPHRASE=${passphrase}\nTAB_WAIT_SECONDS=10\n`);
  // The KV namespace id in wrangler.jsonc.
  seedTestClients(join(stateDir, "state"), "00000000000000000000000000000000");

  // wrangler.jsonc, but with a version id the tests know: locally the version_metadata binding gets a
  // random one nothing can read, and the relay deliberately doesn't show it. A var of the same shape stands in.
  const version = randomUUID();
  const { $schema: _schema, version_metadata: _binding, ...settings } = parseJsonc(readFileSync(join(relayDir, "wrangler.jsonc"), "utf8"));
  const configFile = join(stateDir, `wrangler-${port}.json`);
  writeFileSync(
    configFile,
    JSON.stringify({ ...settings, main: join(relayDir, "src/index.ts"), vars: { CF_VERSION_METADATA: { id: version, tag: "", timestamp: new Date().toISOString() } } }),
  );

  // Wrangler itself, not through npx, in a process group of its own: stopping it must stop its
  // workerd too, or the old relay keeps the port and answers in the next one's place.
  const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "wrangler-dist", "cli.js");
  const child: ChildProcess = spawn(
    process.execPath,
    [wrangler, "dev", "-c", configFile, "--port", String(port), "--persist-to", join(stateDir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false"],
    { cwd: relayDir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" }, detached: process.platform !== "win32" },
  );
  let log = "";
  child.stdout?.on("data", (d) => (log += d));
  child.stderr?.on("data", (d) => (log += d));

  const url = `http://localhost:${port}`;
  const deadline = Date.now() + 45_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/v1/info`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }

  return {
    url,
    version,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((done) => child.once("exit", done));
        if (process.platform === "win32") child.kill("SIGTERM");
        else process.kill(-child.pid!, "SIGTERM");
        await exited;
      }
      // Until the port is free: the next relay on it must be the one that answers.
      for (const deadline = Date.now() + 15_000; Date.now() < deadline; ) {
        try {
          await fetch(`${url}/v1/info`);
        } catch {
          return;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`the relay on port ${port} didn't stop`);
    },
  };
}
