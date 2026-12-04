import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { UserError } from "./ui.js";

const require = createRequire(import.meta.url);
const WRANGLER_BIN = join(dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");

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

function env(accountId?: string): NodeJS.ProcessEnv {
  return { ...process.env, ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}), WRANGLER_HIDE_BANNER: "true" };
}

/** Runs the Wrangler that ships with this package. */
export function wrangler(args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRANGLER_BIN, ...args], {
      cwd: options.cwd,
      env: env(options.accountId),
      stdio: options.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d));
    child.stderr?.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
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
  return spawn(process.execPath, [WRANGLER_BIN, ...args], { cwd: options.cwd, env: env(options.accountId), stdio: ["ignore", "pipe", "pipe"] });
}

/** The JSON a Wrangler command printed, skipping any lines before it. */
export function parseJsonOutput<T>(output: string): T {
  const start = output.search(/^[[{]/m);
  if (start < 0) throw new Error(`Expected JSON from Wrangler, got: ${output.slice(0, 200)}`);
  return JSON.parse(output.slice(start)) as T;
}
