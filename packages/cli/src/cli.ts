#!/usr/bin/env node
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CONFIG_DIR, devPassphrase, forgetRelay, generatePassphrase, rememberRelay } from "./store.js";
import { UserError, accent, ask, askSecret, bold, choose, confirm, cyan, detail, dim, fail, interactive, log, ok, step, title, warn } from "./ui.js";
import { parseJsonOutput, spawnWrangler, wrangler, wranglerOk } from "./wrangler.js";

const VERSION = (createRequire(import.meta.url)("../package.json") as { version: string }).version;
const RELAY_DIR = fileURLToPath(new URL("../relay/", import.meta.url));
const BUNDLE = JSON.parse(readFileSync(join(RELAY_DIR, "settings.json"), "utf8")) as { relayVersion: number; settings: Record<string, unknown> };
const DEFAULT_NAME = "tabwire-relay";
const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MIN_PASSPHRASE = 10;

const HELP = `
  ${accent("◆")} ${bold("tabwire-relay")} ${dim(`v${VERSION}`)}
  Your own relay between AI agents and your web apps, on your Cloudflare account.

  ${bold("Usage")}
    npx tabwire-relay ${cyan("<command>")} [options]

  ${bold("Commands")}
    ${cyan("deploy")}        Deploy your relay, or update it to this version
    ${cyan("dev")}           Run a relay on this computer, for local agents and app development
    ${cyan("passphrase")}    Change the owner passphrase. Signs out every browser and AI connection.
    ${cyan("remove")}        Delete the relay and everything it stores

  ${bold("Options")}
    --name <name>      Worker name ${dim(`(default: ${DEFAULT_NAME})`)}
    --account <id>     Cloudflare account id or name, if your login has several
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
  const { values, positionals } = parseArgs({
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
  if (values.version) return log(VERSION);
  const command = positionals[0];
  if (values.help || !command) return log(HELP);

  const name = values.name ?? DEFAULT_NAME;
  if (!WORKER_NAME.test(name)) throw new UserError(`"${name}" isn't a valid Worker name: use lowercase letters, digits and dashes.`);
  const port = Number(values.port ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError(`"${values.port}" isn't a valid port.`);
  const flags: Flags = { name, port, ...(values.account ? { account: values.account } : {}) };

  switch (command) {
    case "deploy":
      return deploy(flags);
    case "dev":
      return dev(flags);
    case "passphrase":
      return changePassphrase(flags);
    case "remove":
      return remove(flags);
    default:
      throw new UserError(`Unknown command "${command}". Run npx tabwire-relay --help to see the commands.`);
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function deploy(flags: Flags): Promise<void> {
  title(`deploy ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };

  const kvTitle = `${flags.name}-oauth`;
  const kvId = await step(
    "Storage for AI sign-ins",
    async () => (await findNamespace(kvTitle, run)) ?? (await createNamespace(kvTitle, run)),
    () => `Storage for AI sign-ins ${dim(kvTitle)}`,
  );

  const secrets = await workerSecrets(flags.name, run);
  let newPassphrase: { value: string; generated: boolean } | undefined;
  if (!secrets?.includes("OWNER_PASSPHRASE")) {
    log();
    log(`  Your relay needs an ${bold("owner passphrase")}. You type it once on each browser you connect,`);
    log(`  and when you add an app to Claude, ChatGPT or another AI agent. Nobody can use your relay without it.`);
    log();
    newPassphrase = await choosePassphrase();
    log();
  }

  const dir = workerDir({ name: flags.name, kvId });
  try {
    const args = ["deploy", "-c", join(dir, "wrangler.json")];
    if (newPassphrase) {
      const secretsFile = join(dir, "secrets.json");
      writeFileSync(secretsFile, JSON.stringify({ OWNER_PASSPHRASE: newPassphrase.value }), { mode: 0o600 });
      args.push("--secrets-file", secretsFile);
    }
    const output = await step(`Deploying relay version ${BUNDLE.relayVersion}`, async () => {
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
    });
    const url = /https:\/\/[^\s]+\.workers\.dev/.exec(output)?.[0];
    if (!url) throw new UserError("Deployed, but Wrangler didn't print the relay's address.", output.trim());

    rememberRelay({ name: flags.name, url, accountId: account.id, accountName: account.name, kvId });
    const online = await step("Waiting for the relay to come online", () => waitForRelay(url), (up) =>
      up ? "Relay is online" : "Relay deployed; its address can take a minute to start working",
    );
    if (!online) warn(`If ${url} doesn't load yet, give it a minute: new workers.dev addresses take a moment.`);

    log();
    log(`  ${bold("Your relay address")}`);
    log(`  ${accent(url)}`);
    if (newPassphrase?.generated) {
      log();
      log(`  ${bold("Owner passphrase")}`);
      log(`  ${accent(newPassphrase.value)}`);
      log(`  ${dim("Save it in your password manager now. It isn't stored anywhere you can read it back.")}`);
    }
    log();
    log(`  ${bold("Next")}`);
    log(`  1. Open an app that supports Tabwire and press its Connect button.`);
    log(`  2. Paste the relay address, then type your owner passphrase.`);
    log(`  3. The app shows its MCP address. Add it to your AI app: in Claude, open`);
    log(`     Settings › Connectors › Add custom connector; elsewhere, add a remote MCP server.`);
    log();
    log(`  ${dim("Update later with")} npx tabwire-relay@latest deploy${flags.name === DEFAULT_NAME ? "" : ` --name ${flags.name}`}`);
    log();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function changePassphrase(flags: Flags): Promise<void> {
  title(`passphrase ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };
  if (!(await workerSecrets(flags.name, run))) {
    throw new UserError(`There's no relay called "${flags.name}" in ${account.name}. Run npx tabwire-relay deploy first.`);
  }

  log();
  log(`  A new passphrase ${bold("signs out everyone")}: every connected browser and every AI`);
  log(`  connection. Each connects again with the new passphrase.`);
  log();
  if (interactive && !(await confirm("Change the passphrase?"))) return log(`\n  Nothing changed.\n`);
  const passphrase = await choosePassphrase();
  await step("Saving the new passphrase", () =>
    wranglerOk(["secret", "put", "OWNER_PASSPHRASE", "--name", flags.name], { ...run, input: passphrase.value }, "Cloudflare didn't accept the new passphrase."),
  );
  log();
  if (passphrase.generated) {
    log(`  ${bold("New owner passphrase")}`);
    log(`  ${accent(passphrase.value)}`);
    log(`  ${dim("Save it in your password manager now.")}`);
    log();
  }
  log(`  Done. Connect your browsers and AI apps again with the new passphrase.`);
  log();
}

async function remove(flags: Flags): Promise<void> {
  title(`remove ${dim(flags.name)}`);
  const account = await cloudflareAccount(flags.account);
  const run = { accountId: account.id };
  const exists = (await workerSecrets(flags.name, run)) !== undefined;
  const kvTitle = `${flags.name}-oauth`;
  const kvId = await findNamespace(kvTitle, run);
  if (!exists && !kvId) {
    forgetRelay(flags.name);
    return log(`\n  There's no relay called "${flags.name}" in ${account.name}. Nothing to remove.\n`);
  }

  log();
  log(`  This deletes the relay ${bold(flags.name)} from ${bold(account.name)}, with every browser`);
  log(`  connection and AI sign-in it holds. Apps and their data aren't touched.`);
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
  forgetRelay(flags.name);
  log();
  log(`  Removed. ${dim("Deploy a fresh one any time with")} npx tabwire-relay deploy`);
  log();
}

async function dev(flags: Flags): Promise<void> {
  title("dev");
  const passphrase = devPassphrase();
  const stateDir = join(CONFIG_DIR, "dev-state");
  mkdirSync(stateDir, { recursive: true });
  const dir = workerDir({ name: "tabwire-relay-dev", kvId: "tabwire-relay-dev-oauth" });
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `OWNER_PASSPHRASE=${passphrase}\n`, { mode: 0o600 });

  const child = spawnWrangler(
    ["dev", "-c", join(dir, "wrangler.json"), "--port", String(flags.port), "--persist-to", stateDir, "--env-file", envFile, "--show-interactive-dev-session=false"],
    { cwd: dir },
  );
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let ready = false;
  let early = "";
  const forward = (chunk: Buffer) => {
    const text = chunk.toString();
    if (!ready) {
      early += text;
      return;
    }
    for (const line of text.split("\n")) if (line.trim()) log(`  ${dim(line.trim())}`);
  };
  child.stdout?.on("data", forward);
  child.stderr?.on("data", forward);

  const stop = () => child.kill("SIGINT");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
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
    child.kill("SIGINT");
    await exited;
    cleanup();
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
  process.exitCode = code === 0 || code === 130 ? 0 : code;
}

// ── Cloudflare ───────────────────────────────────────────────────────────────

interface Account {
  id: string;
  name: string;
}

/** Logs in if needed, then picks the account to use. */
async function cloudflareAccount(wanted?: string): Promise<Account> {
  let who = await whoami();
  if (!who) {
    if (!interactive) throw new UserError("Not logged in to Cloudflare. Run this in a terminal, or set CLOUDFLARE_API_TOKEN.");
    log(`  Log in to Cloudflare in the browser window that opens. A free account is enough.`);
    log();
    await wrangler(["login"], { inherit: true });
    log();
    who = await whoami();
    if (!who) throw new UserError("Still not logged in to Cloudflare.");
  }
  const accounts = who.accounts;
  if (accounts.length === 0) throw new UserError("This Cloudflare login has no accounts.");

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

async function whoami(): Promise<{ accounts: Account[] } | undefined> {
  const result = await wrangler(["whoami", "--json"]);
  if (result.code !== 0) return undefined;
  try {
    const parsed = parseJsonOutput<{ loggedIn?: boolean; accounts?: Account[] }>(result.stdout);
    return parsed.loggedIn ? { accounts: (parsed.accounts ?? []).map(({ id, name }) => ({ id, name })) } : undefined;
  } catch {
    return undefined;
  }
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

async function waitForRelay(url: string): Promise<boolean> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/v1/info`);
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
  const fromEnv = process.env.TABWIRE_PASSPHRASE;
  if (fromEnv) {
    if (fromEnv.length < MIN_PASSPHRASE) throw new UserError(`TABWIRE_PASSPHRASE must be at least ${MIN_PASSPHRASE} characters.`);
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
  process.exitCode = 1;
});
