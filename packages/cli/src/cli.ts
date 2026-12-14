#!/usr/bin/env node
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CODE_MINUTES, codeKey, generateCode } from "./code.js";
import { CONFIG_DIR, devPassphrase, forgetRelay, generatePassphrase, knownRelay, rememberRelay } from "./store.js";
import { UserError, accent, ask, askSecret, bold, choose, confirm, cyan, detail, dim, fail, interactive, log, ok, step, title, warn } from "./ui.js";
import { parseJsonOutput, plain, spawnWrangler, stopProcess, wrangler, wranglerOk } from "./wrangler.js";

const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
const RELAY_DIR = fileURLToPath(new URL("../relay/", import.meta.url));
const BUNDLE = JSON.parse(readFileSync(join(RELAY_DIR, "settings.json"), "utf8")) as { relayVersion: number; settings: Record<string, unknown> };
const DEFAULT_NAME = "tabwire-relay";
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MIN_PASSPHRASE = 10;
/** The first relay version that takes codes from `tabwire-relay code`. */
const CODES_SINCE = 2;
/** Wrangler's own minimum. */
const MIN_NODE = "22.12.0";

const HELP = `
  ${accent("◆")} ${bold("tabwire-relay")} ${dim(`v${VERSION}`)}
  Your own relay between AI agents and your web apps, on your Cloudflare account.

  ${bold("Usage")}
    npx tabwire-relay ${cyan("<command>")} [options]

  ${bold("Commands")}
    ${cyan("deploy")}        Deploy your relay, or update it to this version
    ${cyan("dev")}           Run a relay on this computer, for local agents and app development
    ${cyan("code")}          Print a code that works instead of your passphrase for ${CODE_MINUTES} minutes
    ${cyan("passphrase")}    Change the owner passphrase. Signs out every browser and AI connection.
    ${cyan("remove")}        Delete the relay and everything it stores

  ${bold("Options")}
    --name <name>      Worker name ${dim(`(default: ${DEFAULT_NAME})`)}
    --account <id>     Cloudflare account id (or name), if your login has several
    --port <port>      Port for dev ${dim("(default: 8787)")}
    -h, --help         Show this help
    -v, --version      Show the version
`;

interface Flags {
  name: string;
  account?: string;
  port: number;
}

async function main(argv: string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        account: { type: "string" },
        port: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch (error) {
    // Node's message runs on with advice about positional arguments; its first sentence says it.
    const message = error instanceof Error ? error.message.split(/\.\s/)[0]! : String(error);
    throw new UserError(`${message.replace(/\.$/, "")}.`, "Run npx tabwire-relay --help to see the options.");
  }
  const { values, positionals } = parsed;
  if (values.version) return log(VERSION);
  const command = positionals[0];
  // Anything after the command would be silently ignored: `deploy my-relay` would deploy the default relay.
  if (positionals.length > 1) {
    throw new UserError(`Unexpected "${positionals[1]}".`, `Did you mean --name ${positionals[1]}? Run npx tabwire-relay --help to see the options.`);
  }
  if (values.help || !command) return log(HELP);
  requireNode();

  const name = values.name ?? DEFAULT_NAME;
  if (!WORKER_NAME.test(name)) throw new UserError(`"${name}" isn't a valid Worker name: use lowercase letters, digits and dashes.`);
  if (values.port !== undefined && !/^\d{1,5}$/.test(values.port)) throw new UserError(`"${values.port}" isn't a valid port.`);
  const port = Number(values.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError(`"${values.port}" isn't a valid port.`);
  const flags: Flags = { name, port, ...(values.account ? { account: values.account } : {}) };

  switch (command) {
    case "deploy":
      return deploy(flags);
    case "dev":
      return dev(flags);
    case "code":
      return makeCode(flags);
    case "passphrase":
      return changePassphrase(flags);
    case "remove":
      return remove(flags);
    default:
      throw new UserError(`Unknown command "${command}". Run npx tabwire-relay --help to see the commands.`);
  }
}

function requireNode(): void {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const [needMajor = 0, needMinor = 0] = MIN_NODE.split(".").map(Number);
  if (major > needMajor || (major === needMajor && minor >= needMinor)) return;
  throw new UserError(`tabwire-relay needs Node.js ${MIN_NODE} or newer, because Wrangler does. This is Node.js ${process.versions.node}.`);
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function deploy(flags: Flags): Promise<void> {
  title(`deploy ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };

  // Checked before anything is created: a Worker of that name that isn't a relay stops the deploy untouched.
  const secrets = await workerSecrets(flags.name, run);
  // A relay always has its passphrase from its first upload. A Worker without one is something else.
  if (secrets && !secrets.includes("OWNER_PASSPHRASE")) throw notARelay(flags.name, account.name);
  let newPassphrase: { value: string; generated: boolean } | undefined;
  if (!secrets?.includes("OWNER_PASSPHRASE")) {
    log();
    log(`  Your relay needs an ${bold("owner passphrase")}. You type it once on each browser you connect,`);
    log(`  and when you add an app to Claude, ChatGPT or another AI agent. Nobody can use your relay without it.`);
    log();
    newPassphrase = await choosePassphrase();
    log();
  }

  const kvTitle = `${flags.name}-oauth`;
  const existingKv = await findNamespace(kvTitle, run);
  // No relay of this name, but a namespace with its storage's title: perhaps an earlier relay's, perhaps
  // something else's. The relay would write sign-ins into it, and remove would delete it.
  if (existingKv && !secrets) {
    if (interactive) {
      if (!(await confirm(`A storage namespace called ${kvTitle} already exists in ${account.name}. Use it for this relay?`))) {
        throw new UserError("Nothing was changed.", `Pick another relay name with --name, or delete the namespace ${kvTitle} first.`);
      }
    } else {
      warn(`Using the storage namespace ${kvTitle} that already exists in ${account.name}.`);
    }
  }
  const kvId = await step(
    "Storage for AI sign-ins",
    async () => existingKv ?? (await createNamespace(kvTitle, run)),
    () => `Storage for AI sign-ins ${dim(kvTitle)}`,
  );

  const dir = workerDir({ name: flags.name, kvId });
  const removeDir = () => rmSync(dir, { recursive: true, force: true });
  // The folder may hold the new passphrase: don't leave it behind on Ctrl+C or a closed terminal.
  /** The upload finished: the relay has the passphrase, whatever happens next. */
  let uploaded = false;
  const interrupted = (signal: NodeJS.Signals) => {
    // Stopped mid-deploy: the relay may already use the generated passphrase. Shown before anything that could fail.
    if (newPassphrase?.generated) {
      showPassphrase(
        "Owner passphrase",
        newPassphrase.value,
        uploaded ? "Your relay uses it. Save it now." : "If the relay was created before you stopped, this is its passphrase. Save it, then run deploy again.",
      );
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Windows can hold the folder a moment longer; the passphrase in it is cleaned up with the temp folder.
    }
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15));
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.once(signal, interrupted);
  try {
    const args = ["deploy", "-c", join(dir, "wrangler.json")];
    const secretsFile = join(dir, "secrets.json");
    if (newPassphrase) {
      writeFileSync(secretsFile, JSON.stringify({ OWNER_PASSPHRASE: newPassphrase.value }), { mode: 0o600 });
      args.push("--secrets-file", secretsFile);
    }
    const deployWorker = async (): Promise<string> => {
      for (let attempt = 1; ; attempt++) {
        const result = await wrangler(args, { ...run, cwd: dir });
        const text = `${result.stdout}\n${result.stderr}`;
        if (result.code === 0) return text;
        // Right after a Worker's first upload, Cloudflare can briefly report it missing
        // when Wrangler turns on its workers.dev address. Deploying again succeeds.
        if (attempt < 4 && /Uploaded /.test(text) && /does not exist on your account/.test(text)) {
          await new Promise((r) => setTimeout(r, 3_000 * attempt));
          continue;
        }
        if (/workers\.dev subdomain/i.test(text)) {
          throw new UserError(
            "Your Cloudflare account has no workers.dev subdomain yet.",
            `Pick one at https://dash.cloudflare.com/${account.id}/workers/onboarding, then run this again.\n\n${text.trim()}`,
          );
        }
        throw new UserError("Cloudflare didn't accept the deploy.", text.trim());
      }
    };
    let output: string;
    try {
      output = await step(`Deploying relay version ${BUNDLE.relayVersion}`, deployWorker);
    } catch (error) {
      // The upload may have gone through with the generated passphrase: never lose it. Shown unless
      // Cloudflare positively says there's no relay (a failed check could hide one that has it).
      if (newPassphrase?.generated) {
        const after = await workerSecrets(flags.name, run).catch(() => "unknown" as const);
        if (after === "unknown" || after?.includes("OWNER_PASSPHRASE")) {
          showPassphrase("Owner passphrase", newPassphrase.value, "The relay may have been created with it, although the deploy didn't finish. Save it now, then run deploy again.");
        }
      }
      throw error;
    }
    uploaded = true;
    rmSync(secretsFile, { force: true });
    // Show a generated passphrase the moment it's live, before anything else can fail or be interrupted.
    if (newPassphrase?.generated) {
      showPassphrase(
        "Owner passphrase",
        newPassphrase.value,
        `Save it in your password manager now. It isn't stored anywhere you can read it back.\n  If you lose it, npx tabwire-relay code${relayFlags(flags, account.id)} gets you in without it.`,
      );
    }
    const url = /https:\/\/[^\s]+\.workers\.dev/.exec(output)?.[0];
    if (!url) throw new UserError("Deployed, but Wrangler didn't print the relay's address.", output.trim());

    try {
      rememberRelay({ name: flags.name, url, accountId: account.id, accountName: account.name, kvId });
    } catch (error) {
      // The relay is deployed either way; its address is printed below.
      warn(`Couldn't note the relay in ${CONFIG_DIR}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const online = await step("Waiting for the relay to come online", () => waitForRelay(url), (up) =>
      up ? "Relay is online" : "Relay deployed; its address can take a minute to start working",
    );
    if (!online) warn(`If ${url} doesn't load yet, give it a minute: new workers.dev addresses take a moment.`);

    log();
    log(`  ${bold("Your relay address")}`);
    log(`  ${accent(url)}`);
    log();
    log(`  ${bold("Next")}`);
    log(`  1. Open an app that supports Tabwire and press its Connect button.`);
    log(`  2. Paste the relay address, then type your owner passphrase.`);
    log(`  3. The app shows its MCP address. Add it to your AI app: in Claude, open`);
    log(`     Settings › Connectors › Add custom connector; elsewhere, add a remote MCP server.`);
    log();
    log(`  ${dim("Update later with")} npx tabwire-relay@latest deploy${relayFlags(flags, account.id)}`);
    log();
  } finally {
    for (const signal of signals) process.off(signal, interrupted);
    removeDir();
  }
}

/**
 * The flags that pick this relay, for commands we suggest. The account as its id,
 * which pastes into any shell, where a name given with spaces wouldn't.
 */
function relayFlags(flags: Flags, accountId: string): string {
  return `${flags.name === DEFAULT_NAME ? "" : ` --name ${flags.name}`}${flags.account ? ` --account ${accountId}` : ""}`;
}

function notARelay(name: string, accountName: string): UserError {
  return new UserError(
    `A Worker called "${name}" already exists in ${accountName}, and it isn't a Tabwire relay.`,
    "Nothing was changed. Pick another name with --name.",
  );
}

function showPassphrase(heading: string, value: string, note: string): void {
  log();
  log(`  ${bold(heading)}`);
  log(`  ${accent(value)}`);
  log(`  ${dim(note)}`);
  log();
}

async function changePassphrase(flags: Flags): Promise<void> {
  title(`passphrase ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };
  const secrets = await workerSecrets(flags.name, run);
  if (!secrets) throw new UserError(`There's no relay called "${flags.name}" in ${account.name}. Run npx tabwire-relay deploy first, or pass the relay's --name.`);
  if (!secrets.includes("OWNER_PASSPHRASE")) throw notARelay(flags.name, account.name);
  // Without a person to confirm, a new passphrase must be given: generating one would sign everyone out
  // and leave the only copy in whatever log captured the output.
  if (!interactive && !process.env.TABWIRE_PASSPHRASE) {
    throw new UserError("Run this in a terminal to confirm, or set TABWIRE_PASSPHRASE to the new passphrase.");
  }

  log();
  log(`  A new passphrase ${bold("signs out everyone")}: every connected browser and every AI`);
  log(`  connection. Each connects again with the new passphrase. Codes stop working too.`);
  log();
  log(`  ${dim(`Only lost it? npx tabwire-relay code${relayFlags(flags, account.id)} gets you in without it, and signs nobody out.`)}`);
  log();
  if (interactive && !(await confirm("Change the passphrase?"))) return log(`\n  Nothing changed.\n`);
  const passphrase = await choosePassphrase();
  // Shown before saving: if saving is interrupted after Cloudflare took it, it isn't lost.
  if (passphrase.generated) showPassphrase("New owner passphrase", passphrase.value, "Save it in your password manager now. It takes effect once saved below.");
  try {
    await step("Saving the new passphrase", () =>
      wranglerOk(["secret", "put", "OWNER_PASSPHRASE", "--name", flags.name], { ...run, input: passphrase.value }, "Cloudflare didn't accept the new passphrase."),
    );
  } catch (error) {
    if (passphrase.generated) warn("The passphrase above wasn't saved: the old one may still be in use. Run this again.");
    throw error;
  }
  log();
  log(`  Done. Connect your browsers and AI apps again with the new passphrase.`);
  log();
}

/**
 * A code that works in place of the passphrase for a while, for an owner who
 * lost it. The Cloudflare login is the proof, as for a new passphrase, but
 * nobody is signed out. Only the code's hash goes to the relay's KV, which
 * forgets it after CODE_MINUTES. It's tied to the live Worker version, so a new
 * passphrase ends it (see packages/relay/src/code.ts).
 */
async function makeCode(flags: Flags): Promise<void> {
  title(`code ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };
  const secrets = await workerSecrets(flags.name, run);
  if (!secrets) throw new UserError(`There's no relay called "${flags.name}" in ${account.name}. Run npx tabwire-relay deploy first, or pass the relay's --name.`);
  if (!secrets.includes("OWNER_PASSPHRASE")) throw notARelay(flags.name, account.name);
  const kvTitle = `${flags.name}-oauth`;
  const kvId = await findNamespace(kvTitle, run);
  if (!kvId) throw new UserError(`The relay's storage ${kvTitle} is missing.`, `Run npx tabwire-relay deploy${relayFlags(flags, account.id)} to set it up again.`);

  // The address is known only on the computer that deployed the relay. There, an old relay is caught
  // before it's handed a code it can't take.
  let url: string | undefined;
  try {
    url = knownRelay(flags.name, account.id)?.url;
  } catch {
    // A broken relays.json only costs the version check; the code works without it.
  }
  const version = url ? await relayVersion(url) : undefined;
  if (version !== undefined && version < CODES_SINCE) {
    throw new UserError(
      "Your relay doesn't take codes yet.",
      `Update it first. That keeps your passphrase and every connection:\n  npx tabwire-relay@latest deploy${relayFlags(flags, account.id)}\nThen run this again.`,
    );
  }

  const code = generateCode();
  await step(
    "Saving a code on your relay",
    async () => {
      // The code is tied to the version that's live now: a new passphrase or an update ends it.
      const live = await liveVersion(flags, account);
      await wranglerOk(
        ["kv", "key", "put", codeKey(code, live), new Date().toISOString(), "--namespace-id", kvId, "--ttl", String(CODE_MINUTES * 60), "--remote"],
        run,
        "Cloudflare didn't accept the code.",
      );
    },
    () => "Code saved on your relay",
  );

  log();
  log(`  ${bold("Code")}`);
  log(`  ${accent(code)}`);
  log(`  ${dim(`Works instead of your passphrase for ${CODE_MINUTES} minutes, as often as you need.`)}`);
  log();
  log(`  On your relay's page, tick ${bold("I lost my passphrase")} under the passphrase and enter it.`);
  if (url) log(`  ${dim("Your relay address is")} ${url}`);
  // Not checked: an old relay has no field for it, which is the sign to update.
  // An update ends this code, hence "again".
  if (version === undefined) log(`  ${dim(`No "I lost my passphrase" there? Update the relay with npx tabwire-relay@latest deploy${relayFlags(flags, account.id)}, then run this again.`)}`);
  log();
  log(`  ${dim(`To set a new passphrase instead: npx tabwire-relay passphrase${relayFlags(flags, account.id)}. That signs everyone out and ends this code.`)}`);
  log();
}

/**
 * The id of the relay's Worker version that's serving, which the relay checks
 * codes against. While a gradual deployment splits traffic between two versions,
 * a code tied to either would fail on the other, so there's no code until it ends.
 */
async function liveVersion(flags: Flags, account: { id: string }): Promise<string> {
  const run = { accountId: account.id };
  const result = await wranglerOk(["deployments", "status", "--name", flags.name, "--json"], run, "Couldn't check which version of the relay is live.");
  let versions: unknown;
  try {
    versions = parseJsonOutput<{ versions?: unknown }>(result.stdout).versions;
  } catch {
    // Not JSON: handled below.
  }
  if (!Array.isArray(versions)) throw new UserError("Couldn't read which version of the relay is live from Wrangler.", result.stdout.trim());
  const live = (versions as { version_id?: unknown; percentage?: unknown }[]).filter((v) => typeof v?.percentage === "number" && v.percentage > 0);
  if (live.length > 1) {
    throw new UserError(
      "Your relay is part-way through a gradual deployment.",
      `Finish it first, so one version serves everything:\n  npx tabwire-relay deploy${relayFlags(flags, account.id)}\nThen run this again.`,
    );
  }
  const id = live[0]?.version_id;
  if (typeof id !== "string" || !id) throw new UserError("Couldn't read which version of the relay is live from Wrangler.", result.stdout.trim());
  return id;
}

async function remove(flags: Flags): Promise<void> {
  title(`remove ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };
  const secrets = await workerSecrets(flags.name, run);
  if (secrets && !secrets.includes("OWNER_PASSPHRASE")) throw notARelay(flags.name, account.name);
  const exists = secrets !== undefined;
  const kvTitle = `${flags.name}-oauth`;
  const kvId = await findNamespace(kvTitle, run);
  if (!exists && !kvId) {
    forgetRelay(flags.name);
    return log(`\n  There's no relay called "${flags.name}" in ${account.name}. Nothing to remove.\n`);
  }

  log();
  if (exists) {
    log(`  This deletes the relay ${bold(flags.name)} from ${bold(account.name)}, with every browser`);
    log(`  connection and AI sign-in it holds. Apps and their data aren't touched.`);
  } else {
    // Only a namespace with the matching title: it may belong to something else.
    log(`  There's no relay called ${bold(flags.name)} in ${bold(account.name)}, but there is a storage`);
    log(`  namespace called ${bold(kvTitle)}. This deletes that namespace and everything in it.`);
  }
  log();
  if (!interactive) throw new UserError("Run remove in a terminal: it asks you to confirm.");
  if ((await ask(`Type ${bold(flags.name)} to confirm:`)) !== flags.name) return log(`\n  Nothing removed.\n`);
  log();

  if (exists) await step("Deleting the Worker", () => wranglerOk(["delete", "--name", flags.name, "--force"], { ...run, input: "y\n" }, "Couldn't delete the Worker."));
  if (kvId) {
    await step(`Deleting storage ${dim(kvTitle)}`, () =>
      wranglerOk(["kv", "namespace", "delete", "--namespace-id", kvId], { ...run, input: "y\n" }, "Couldn't delete the storage."),
    );
  }
  try {
    forgetRelay(flags.name);
  } catch (error) {
    // Removed either way; only the local note of it couldn't be updated.
    warn(error instanceof Error ? error.message : String(error));
  }
  log();
  log(`  Removed. ${dim("Deploy a fresh one any time with")} npx tabwire-relay deploy`);
  log();
}

async function dev(flags: Flags): Promise<void> {
  title("dev");
  if (!(await portIsFree(flags.port))) {
    throw new UserError(`Port ${flags.port} is already in use.`, `Stop what's running there, or pick another port with --port.`);
  }
  const passphrase = devPassphrase();
  const stateDir = join(CONFIG_DIR, "dev-state");
  mkdirSync(stateDir, { recursive: true });
  // playwright.config.ts seeds the browser tests' client into this KV id: keep the two in step.
  const dir = workerDir({ name: "tabwire-relay-dev", kvId: "tabwire-relay-dev-oauth" });
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `OWNER_PASSPHRASE=${passphrase}\n`, { mode: 0o600 });

  const child = spawnWrangler(
    ["dev", "-c", join(dir, "wrangler.json"), "--port", String(flags.port), "--persist-to", stateDir, "--env-file", envFile, "--show-interactive-dev-session=false"],
    { cwd: dir },
  );
  const cleanup = () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Windows can hold files a moment after the process ends; the temp folder is cleaned up eventually.
    }
  };
  let ready = false;
  let early = "";
  const forward = (chunk: Buffer) => {
    const text = plain(chunk.toString());
    if (!ready) {
      early += text;
      return;
    }
    for (const line of text.split("\n")) if (line.trim()) log(`  ${dim(line.trim())}`);
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);

  let stopping = false;
  const stop = () => {
    // A second Ctrl+C means it: end Wrangler and everything it started, now.
    stopProcess(child, stopping);
    stopping = true;
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  const exited = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 0)));

  const url = `http://localhost:${flags.port}`;
  const up = await step("Starting the relay", async () => {
    const started = Date.now();
    while (Date.now() - started < 60_000) {
      if (child.exitCode !== null) return false;
      try {
        if ((await fetch(`${url}/v1/info`)).ok) return true;
      } catch {
        // not yet
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    return false;
  }, () => "Relay running on this computer");
  if (!up) {
    stopProcess(child);
    await exited;
    cleanup();
    if (stopping) return log(`\n  Stopped.\n`);
    throw new UserError(`The relay didn't start on port ${flags.port}.`, early);
  }
  ready = true;

  log();
  log(`  ${dim("Relay address")}     ${accent(url)}`);
  log(`  ${dim("Owner passphrase")}  ${accent(passphrase)}  ${dim(`(kept in ${CONFIG_DIR})`)}`);
  log();
  log(`  In your app, set ${cyan(`relay: "${url}"`)} or paste the address in its Connect dialog.`);
  log(`  Then add the app to a local agent, with your app's id. For Claude Code:`);
  log(`  ${cyan(`claude mcp add --transport http <app-id> ${url}/s/<app-id>/mcp`)}`);
  log();
  log(`  ${dim("Requests show up below. Press Ctrl+C to stop.")}`);
  log();

  const code = await exited;
  cleanup();
  // Stopped by Ctrl+C: a clean exit, whatever code the forced stop left (taskkill /F on Windows).
  process.exitCode = stopping || code === 0 || code === 130 ? 0 : code;
}

// ── Cloudflare ───────────────────────────────────────────────────────────────

interface Account {
  id: string;
  name: string;
}

/** Logs in if needed, then picks the account to use. */
async function cloudflareAccount(fromFlag?: string): Promise<Account> {
  const wanted = fromFlag ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  let who = await whoami(wanted);
  if (!who) {
    if (!interactive) throw new UserError("Not logged in to Cloudflare. Run this in a terminal, or set CLOUDFLARE_API_TOKEN.");
    log(`  Log in to Cloudflare in the browser window that opens. A free account is enough.`);
    log();
    await wrangler(["login"], { inherit: true });
    log();
    who = await whoami(wanted);
    if (!who) throw new UserError("Still not logged in to Cloudflare.");
  }
  const accounts = who.accounts;
  // An API token without permission to list accounts: trust the id we were given.
  if (accounts.length === 0 && wanted) {
    // Only an id can be used blind: a name can't be checked without listing accounts.
    if (!/^[0-9a-f]{32}$/.test(wanted)) throw new UserError(`"${wanted}" isn't an account id, and this API token can't list accounts to find it by name. Pass the account id.`);
    accounts.push({ id: wanted, name: wanted });
  }
  if (accounts.length === 0) throw new UserError("This Cloudflare login shows no accounts. Pass --account <id> or set CLOUDFLARE_ACCOUNT_ID.");

  let account: Account | undefined;
  if (wanted) {
    account = accounts.find((a) => a.id === wanted || a.name.toLowerCase() === wanted.toLowerCase());
    if (!account) throw new UserError(`No account "${wanted}". Yours: ${accounts.map((a) => `${a.name} (${a.id})`).join(", ")}.`);
  } else if (accounts.length === 1) {
    account = accounts[0];
  } else {
    if (!interactive) throw new UserError("This login has several accounts. Pick one with --account <id>.");
    account = await choose("Which Cloudflare account should the relay live in?", accounts, (a) => `${a.name} ${dim(a.id)}`);
  }
  ok(`Cloudflare account ${bold(account!.name)}`);
  return account!;
}

/**
 * The login's accounts, or undefined when not logged in. Any other failure (a bad
 * API token, no network) stops with Wrangler's own words, except for an API token
 * that may not list accounts while the account id was given: that one is trusted.
 */
async function whoami(wanted: string | undefined): Promise<{ accounts: Account[] } | undefined> {
  const result = await wrangler(["whoami", "--json"]);
  let parsed: { loggedIn?: boolean; accounts?: Account[] } | undefined;
  try {
    parsed = parseJsonOutput(result.stdout);
  } catch {
    // not JSON: Wrangler printed an error instead
  }
  if (parsed?.loggedIn === false) return undefined;
  if (parsed?.loggedIn) return { accounts: (parsed.accounts ?? []).map(({ id, name }) => ({ id, name })) };
  const output = `${result.stdout}\n${result.stderr}`.trim();
  // What Wrangler 4.171 prints for a token Cloudflare won't take: a malformed one fails its first check,
  // a wrong or revoked one the account list (code 9109). With --account, an account token is trusted below.
  const refused = output.includes("A request to the Cloudflare API (/user/tokens/verify) failed") || (!wanted && output.includes("Invalid access token [code: 9109]"));
  if (process.env.CLOUDFLARE_API_TOKEN && refused) {
    throw new UserError(
      "Cloudflare didn't accept your CLOUDFLARE_API_TOKEN.",
      `Check the token, or unset it to use your Wrangler login. An account API token also needs --account <account id> (or CLOUDFLARE_ACCOUNT_ID).\n\n${output}`,
    );
  }
  if (process.env.CLOUDFLARE_API_TOKEN && wanted) return { accounts: [] };
  throw new UserError("Couldn't check your Cloudflare login.", output);
}

async function findNamespace(kvTitle: string, run: { accountId: string }): Promise<string | undefined> {
  const result = await wranglerOk(["kv", "namespace", "list"], run, "Couldn't list your KV namespaces.");
  return parseJsonOutput<{ id: string; title: string }[]>(result.stdout).find((ns) => ns.title === kvTitle)?.id;
}

async function createNamespace(kvTitle: string, run: { accountId: string }): Promise<string> {
  await wranglerOk(["kv", "namespace", "create", kvTitle], run, "Couldn't create the KV namespace.");
  const id = await findNamespace(kvTitle, run);
  if (!id) throw new UserError(`Created the KV namespace ${kvTitle}, but can't find it.`);
  return id;
}

/**
 * The Worker's secret names, or undefined when there's no such Worker yet.
 * Any other failure stops the command: mistaking it for "no relay yet" would make
 * deploy set a new passphrase and lock everyone out.
 */
async function workerSecrets(name: string, run: { accountId: string }): Promise<string[] | undefined> {
  const result = await wrangler(["secret", "list", "--name", name, "--format", "json"], run);
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.code !== 0) {
    if (isMissingWorker(output)) return undefined;
    throw new UserError(`Couldn't check the relay "${name}" on Cloudflare.`, output.trim());
  }
  try {
    return parseJsonOutput<{ name: string }[]>(result.stdout).map((s) => s.name);
  } catch {
    throw new UserError(`Couldn't read the relay's settings from Wrangler.`, output.trim());
  }
}

/** A temporary folder with the bundled Worker and a Wrangler config for it. */
function workerDir({ name, kvId }: { name: string; kvId: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "tabwire-relay-"));
  copyFileSync(join(RELAY_DIR, "worker.js"), join(dir, "worker.js"));
  const config = {
    name,
    main: "worker.js",
    no_bundle: true,
    workers_dev: true,
    ...BUNDLE.settings,
    kv_namespaces: [{ binding: "OAUTH_KV", id: kvId }],
  };
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config, null, 2));
  return dir;
}

/** Wrangler's ways of saying the Worker doesn't exist (checked against Wrangler 4.171). */
function isMissingWorker(output: string): boolean {
  return /Worker "[^"]*" not found|\[code: 10007\]|does not exist on your account/i.test(output);
}

/**
 * Each address is checked on its own: macOS lets a program bind the wildcard address while
 * another holds 127.0.0.1 and ::1 (as Wrangler does), and a loopback address while another
 * holds the wildcard (as Node servers do by default).
 */
async function portIsFree(port: number): Promise<boolean> {
  for (const host of ["127.0.0.1", "::1", "0.0.0.0"]) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      // An address this computer doesn't have (IPv6 turned off, or no ::1): nothing can hold the port there.
      server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT"));
      server.listen(port, host, () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}

/** The relay's version from /v1/info, or undefined if it doesn't answer as a relay. */
async function relayVersion(url: string): Promise<number | undefined> {
  try {
    const res = await fetch(`${url}/v1/info`, { signal: AbortSignal.timeout(10_000) });
    const info = (await res.json()) as { name?: string; relayVersion?: unknown };
    return res.ok && info.name === "tabwire-relay" && typeof info.relayVersion === "number" ? info.relayVersion : undefined;
  } catch {
    return undefined;
  }
}

async function waitForRelay(url: string): Promise<boolean> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/v1/info`, { signal: AbortSignal.timeout(10_000) });
      if (res.ok && ((await res.json()) as { name?: string }).name === "tabwire-relay") return true;
    } catch {
      // DNS for a new workers.dev address can take a moment
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
  return false;
}

// ── Passphrase ───────────────────────────────────────────────────────────────

/** Asks for a passphrase, or makes one. Without a terminal: TABWIRE_PASSPHRASE, or a generated one. */
async function choosePassphrase(): Promise<{ value: string; generated: boolean }> {
  // Only without a terminal: someone at the keyboard choosing a passphrase (say, after a leak) must
  // never get an old one from their environment instead.
  const fromEnv = interactive ? undefined : process.env.TABWIRE_PASSPHRASE;
  if (interactive && process.env.TABWIRE_PASSPHRASE) log(`  ${dim("TABWIRE_PASSPHRASE is set but not used here: in a terminal, you choose.")}`);
  if (fromEnv) {
    if (fromEnv.length < MIN_PASSPHRASE) throw new UserError(`TABWIRE_PASSPHRASE must be at least ${MIN_PASSPHRASE} characters.`);
    if (fromEnv !== fromEnv.trim()) throw new UserError("TABWIRE_PASSPHRASE must not start or end with a space.");
    return { value: fromEnv, generated: false };
  }
  if (!interactive) return { value: generatePassphrase(), generated: true };

  for (;;) {
    const first = await askSecret(`Choose a passphrase ${dim("(or press Enter to generate a strong one)")}:`);
    if (!first) return { value: generatePassphrase(), generated: true };
    if (first.length < MIN_PASSPHRASE) {
      fail(`Use at least ${MIN_PASSPHRASE} characters.`);
      continue;
    }
    // Cloudflare trims a secret set through `wrangler secret put`; a space at the end would be lost.
    if (first !== first.trim()) {
      fail("Don't start or end it with a space.");
      continue;
    }
    if ((await askSecret("Type it again:")) === first) return { value: first, generated: false };
    fail("Those didn't match. Try again.");
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  log();
  if (error instanceof UserError) {
    fail(error.message);
    if (error.details) detail(error.details);
  } else {
    fail(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) detail(error.stack);
  }
  log();
  process.exitCode = error instanceof UserError ? error.exitCode : 1;
});
