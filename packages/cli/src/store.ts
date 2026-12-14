import { randomInt } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { UserError } from "./ui.js";
import { join } from "node:path";

/** Where the CLI remembers relays it deployed and the local dev passphrase. */
export const CONFIG_DIR = process.env.TABWIRE_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "tabwire");

export interface DeployedRelay {
  name: string;
  url: string;
  accountId: string;
  accountName: string;
  kvId: string;
}

interface Stored {
  relays?: Record<string, DeployedRelay>;
  devPassphrase?: string;
}

function read(): Stored {
  const file = join(CONFIG_DIR, "relays.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    return JSON.parse(text) as Stored;
  } catch {
    // Never overwrite it: it holds the dev passphrase and the list of deployed relays.
    throw new UserError(`${file} isn't valid JSON.`, "Fix it, or delete it to start over. It holds the dev passphrase and the list of deployed relays.");
  }
}

function write(data: Stored): void {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const file = join(CONFIG_DIR, "relays.json");
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function rememberRelay(relay: DeployedRelay): void {
  const data = read();
  write({ ...data, relays: { ...data.relays, [relay.name]: relay } });
}

/** A relay this computer deployed, if it remembers one of that name in that account. */
export function knownRelay(name: string, accountId: string): DeployedRelay | undefined {
  const relay = read().relays?.[name];
  return relay?.accountId === accountId ? relay : undefined;
}

export function forgetRelay(name: string): void {
  const data = read();
  const relays = { ...data.relays };
  delete relays[name];
  write({ ...data, relays });
}

/** The passphrase for `tabwire-relay dev`, made once per computer. */
export function devPassphrase(): string {
  const data = read();
  if (data.devPassphrase) return data.devPassphrase;
  const passphrase = generatePassphrase();
  write({ ...data, devPassphrase: passphrase });
  return passphrase;
}

/** Four groups of four, easy to type on a phone: about 80 bits. */
export function generatePassphrase(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"; // no 0/o, 1/l/i
  const group = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return [group(), group(), group(), group()].join("-");
}
