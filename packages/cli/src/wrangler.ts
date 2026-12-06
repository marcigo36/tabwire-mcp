import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { UserError } from "./ui.js";

const require = createRequire(import.meta.url);
/**
 * Wrangler's real entry point. Its `bin/wrangler.js` only checks the Node version
 * (we do that up front) and starts this in a second process, which Ctrl+C on
 * Windows can leave running.
 */
const WRANGLER_CLI = join(dirname(require.resolve("wrangler/package.json")), "wrangler-dist", "cli.js");
const NODE_ARGS = ["--no-warnings", WRANGLER_CLI];

export interface RunOptions {
  /** Cloudflare account to act on, when the login has several. */
  accountId?: string;
  cwd?: string;
  /** Text for stdin, for example a secret. */
  input?: string;
  /** Let Wrangler talk to the terminal directly (login, dev). */
  inherit?: boolean;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Every environment variable Wrangler 4.171 reads (through am-i-vibing) to decide
 * it's run by an AI agent, singly or in combination (Copilot: TERM_PROGRAM with
 * GIT_PAGER; Zed: TERM_PROGRAM with PAGER; Bolt: npm_config_yes with its shell).
 * It then behaves differently, for example registering the account's workers.dev
 * subdomain under the current folder's name without asking. tabwire-relay drives
 * Wrangler itself, so Wrangler never sees them. The Wrangler version is pinned:
 * check this list when bumping it.
 */
const AGENT_MARKERS = [
  "AGENT", "AI_AGENT", "AIDER_API_KEY", "AMP_CURRENT_THREAD_ID", "ANTIGRAVITY_AGENT", "ANTIGRAVITY_PROJECT_ID",
  "AUGMENT_AGENT", "CLAUDECODE", "CODEIUM_EDITOR_APP_ROOT", "CODEX_THREAD_ID", "CRUSH", "CURSOR_TRACE_ID",
  "GEMINI_CLI", "GIT_PAGER", "npm_config_yes", "OPENCODE", "OPENCODE_APP_INFO", "OPENCODE_BIN_PATH", "OPENCODE_MODES",
  "OPENCODE_SERVER", "PAGER", "PI_CODING_AGENT", "QWEN_CODE", "REPL_ID", "REPLIT_MODE", "TERM_PROGRAM",
];

/**
 * What would make Wrangler act on a differently named Worker than the one asked for:
 * CLOUDFLARE_ENV picks a config environment, which appends "-<env>" to the Worker's
 * name in deploy (but not in `secret --name`), and WRANGLER_CI_OVERRIDE_NAME renames
 * it outright. Either would make every deploy look like a first one.
 */
const RENAMERS = ["CLOUDFLARE_ENV", "WRANGLER_CI_OVERRIDE_NAME"];

function env(accountId?: string): NodeJS.ProcessEnv {
  const vars: NodeJS.ProcessEnv = {
    ...process.env,
    ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
    WRANGLER_HIDE_BANNER: "true",
    // After a login, Wrangler may otherwise ask about updating its AI skills.
    WRANGLER_NO_SKILLS_UPDATE_PROMPTS: "true",
  };
  for (const name of [...AGENT_MARKERS, ...RENAMERS]) delete vars[name];
  // Jules is recognised by its user name with its home folder; HOME itself must stay.
  if (vars.USER === "swebot") delete vars.USER;
  return vars;
}

let neutral: string | undefined;
/**
 * An empty folder to run Wrangler in, with an empty config. In the user's current
 * folder Wrangler would read that folder's config and .env files and act on the
 * wrong project, and without a config of its own it searches parent folders.
 */
function neutralDir(): string {
  if (!neutral) {
    const dir = mkdtempSync(join(tmpdir(), "tabwire-wrangler-"));
    writeFileSync(join(dir, "wrangler.json"), "{}\n");
    neutral = dir;
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return neutral;
}

/** Every command gets a config: the caller's, or the neutral folder's empty one. */
function withConfig(args: string[], cwd: string | undefined): string[] {
  if (args.includes("-c") || args.includes("--config") || cwd) return args;
  return [...args, "-c", join(neutralDir(), "wrangler.json")];
}

/**
 * Stops a Wrangler and everything it started. On Windows a signal only ends the
 * process itself and leaves workerd running, so the whole tree is ended.
 */
export function stopProcess(child: ChildProcess, force = false): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill(force ? "SIGKILL" : "SIGINT");
}

/** Wrangler colours its errors even with NO_COLOR; the CLI shows them as plain text. */
export function plain(text: string): string {
  return stripVTControlCharacters(text);
}

/** Runs the Wrangler that ships with this package. */
export function wrangler(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...NODE_ARGS, ...withConfig(args, options.cwd)], {
      cwd: options.cwd ?? neutralDir(),
      env: env(options.accountId),
      stdio: options.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: plain(stdout), stderr: plain(stderr) }));
    if (child.stdin) child.stdin.end(options.input ?? "");
  });
}

/** Like {@link wrangler}, but a failure stops the command with Wrangler's own output. */
export async function wranglerOk(args: string[], options: RunOptions, what: string): Promise<RunResult> {
  const result = await wrangler(args, options);
  if (result.code !== 0) throw new UserError(what, `${result.stdout}\n${result.stderr}`.trim());
  return result;
}

/** Starts a long-running Wrangler (dev) with piped output. */
export function spawnWrangler(args: string[], options: RunOptions = {}): ChildProcess {
  return spawn(process.execPath, [...NODE_ARGS, ...args], { cwd: options.cwd ?? neutralDir(), env: env(options.accountId), stdio: ["ignore", "pipe", "pipe"] });
}

/** The JSON a Wrangler command printed, skipping any lines before it. */
export function parseJsonOutput<T>(output: string): T {
  const start = output.search(/^[[{]/m);
  if (start < 0) throw new Error(`Expected JSON from Wrangler, got: ${output.slice(0, 200)}`);
  return JSON.parse(output.slice(start)) as T;
}
