import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Ports apart from the dev servers (8787, 5173) and the other tests (8794, 8796, 8799). */
export const RELAY = "http://localhost:8792";
export const DEMO = "http://localhost:5179";
export const APP = "tabwire-demo";

/** Where `tabwire-relay dev` keeps its passphrase and state during the e2e run. Wiped at each start. */
export const TABWIRE_HOME = join(tmpdir(), "tabwire-e2e");

/** The passphrase `tabwire-relay dev` generated for this run. */
export function devPassphrase(): string {
  return (JSON.parse(readFileSync(join(TABWIRE_HOME, "relays.json"), "utf8")) as { devPassphrase: string }).devPassphrase;
}
