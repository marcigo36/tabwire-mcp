import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

/** Builds the CLI with a fresh relay bundle, so the tests run what `npx` would. */
export function setup() {
  execFileSync("npm", ["run", "build", "-w", "tabwire-relay"], { cwd: resolve(import.meta.dirname, "../../.."), stdio: "inherit", shell: process.platform === "win32" });
}
