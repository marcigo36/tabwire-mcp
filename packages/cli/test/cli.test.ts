import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const CLI = resolve(import.meta.dirname, "../dist/cli.js");
const home = mkdtempSync(join(tmpdir(), "tabwire-cli-test-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

function run(args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, TABWIRE_HOME: home, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise<number>((r) => child.on("exit", (code) => r(code ?? 0)));
  return { child, exited, output: () => output };
}

describe("tabwire-relay", () => {
  it("prints help, and refuses unknown commands and bad names", async () => {
    const help = run(["--help"]);
    expect(await help.exited).toBe(0);
    expect(help.output()).toContain("deploy");
    expect(help.output()).toContain("Print a code that works instead of your passphrase for 15 minutes");

    const unknown = run(["frobnicate"]);
    expect(await unknown.exited).toBe(1);
    expect(unknown.output()).toContain('Unknown command "frobnicate"');

    const badName = run(["deploy", "--name", "Not_Valid"]);
    expect(await badName.exited).toBe(1);
    expect(badName.output()).toContain("isn't a valid Worker name");
  });

  it("runs the bundled relay locally with a passphrase kept for next time", { timeout: 90_000 }, async () => {
    const port = 8794;
    const dev = run(["dev", "--port", String(port)]);
    try {
      const base = `http://localhost:${port}`;
      const deadline = Date.now() + 60_000;
      while (!dev.output().includes("Press Ctrl+C") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      expect(dev.output()).toContain(`Relay address     ${base}`);

      const { devPassphrase } = JSON.parse(readFileSync(join(home, "relays.json"), "utf8")) as { devPassphrase: string };
      expect(dev.output()).toContain(devPassphrase);
      expect(await (await fetch(`${base}/v1/info`)).json()).toMatchObject({ name: "tabwire-relay" });
      // Deploys carry the binding that codes from `code` are tied to.
      const bundle = JSON.parse(readFileSync(resolve(import.meta.dirname, "../relay/settings.json"), "utf8")) as { settings: Record<string, unknown> };
      expect(bundle.settings.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });

      const enroll = (passphrase: string) =>
        fetch(`${base}/enroll`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify({ app: "cli-app", origin: "http://localhost:5173", passphrase }),
        });
      expect((await enroll(devPassphrase)).status).toBe(200);
      expect((await enroll("not-the-passphrase")).status).toBe(401);
    } finally {
      // Never leave a relay on the port for the next run, even when an assertion failed.
      dev.child.kill("SIGINT");
    }
    expect(await dev.exited).toBe(0);
  });
});
