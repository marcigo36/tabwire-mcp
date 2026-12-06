import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { seedTestClients } from "./test-clients.mjs";

export interface RunningRelay {
  url: string;
  stop(): Promise<void>;
}

/** Runs the relay under `wrangler dev` with the given passphrase, keeping state in `stateDir`. */
export async function startRelay(port: number, passphrase: string, stateDir: string): Promise<RunningRelay> {
  const relayDir = resolve(import.meta.dirname, "..");
  const envFile = join(stateDir, `relay-${port}.env`);
  writeFileSync(envFile, `OWNER_PASSPHRASE=${passphrase}\nTAB_WAIT_SECONDS=10\n`);
  // The KV namespace id in wrangler.jsonc.
  seedTestClients(join(stateDir, "state"), "00000000000000000000000000000000");

  const child: ChildProcess = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(port), "--persist-to", join(stateDir, "state"), "--env-file", envFile, "--show-interactive-dev-session=false"],
    { cwd: relayDir, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" }, shell: process.platform === "win32" },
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
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.once("exit", () => done());
        child.kill("SIGTERM");
      }),
  };
}
