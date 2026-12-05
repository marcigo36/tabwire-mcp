import { createInterface } from "node:readline/promises";

const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
const paint = (open: number, close: number) => (text: string) => (color ? `\x1b[${open}m${text}\x1b[${close}m` : text);

export const bold = paint(1, 22);
export const dim = paint(2, 22);
export const green = paint(32, 39);
export const red = paint(31, 39);
export const yellow = paint(33, 39);
export const cyan = paint(36, 39);
export const accent = paint(94, 39);

/**
 * Someone at a keyboard can answer questions. Decided by the input alone: output
 * piped to a log (`… | tee log`) still has a person typing.
 */
export const interactive = process.stdin.isTTY === true;
/** Where questions go: the terminal, even when the regular output is piped away. */
const promptOut = process.stdout.isTTY ? process.stdout : process.stderr;
/** Spinners only on a terminal: in a log they'd be noise. */
const animated = process.stdout.isTTY === true;

export function log(text = ""): void {
  process.stdout.write(`${text}\n`);
}

/** The first lines of every command. */
export function title(text: string): void {
  log();
  log(`  ${accent("◆")} ${bold("Tabwire relay")} ${dim("·")} ${text}`);
  log();
}

export function ok(text: string): void {
  log(`  ${green("✓")} ${text}`);
}

export function warn(text: string): void {
  log(`  ${yellow("!")} ${text}`);
}

export function fail(text: string): void {
  log(`  ${red("✗")} ${text}`);
}

/** Indented detail lines under a step, for example a tool's own output on failure. */
export function detail(text: string): void {
  for (const line of text.trimEnd().split("\n")) log(`    ${dim(line)}`);
}

/** Thrown to stop a command with a message for the user (no stack trace). */
export class UserError extends Error {
  constructor(
    message: string,
    readonly details?: string,
    /** The process exit code: 1, or 130 for a cancel (as after Ctrl+C). */
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** Runs `work` with a spinner, then marks the step done or failed. */
export async function step<T>(label: string, work: () => Promise<T>, done?: (value: T) => string): Promise<T> {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  const timer = animated
    ? setInterval(() => process.stdout.write(`\r  ${accent(frames[frame++ % frames.length]!)} ${label}`), 80)
    : undefined;
  if (!animated) log(`  … ${label}`);
  try {
    const value = await work();
    if (timer) process.stdout.write("\r\x1b[2K");
    ok(done ? done(value) : label);
    return value;
  } catch (error) {
    if (timer) process.stdout.write("\r\x1b[2K");
    fail(label);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: promptOut });
  try {
    // Ctrl+C, or the input closing, cancels: without this the process would just end with code 0.
    return await new Promise<string>((resolve, reject) => {
      const cancel = () => reject(new UserError("Cancelled.", undefined, 130));
      rl.once("SIGINT", cancel);
      rl.once("close", cancel);
      rl.question(`  ${accent("?")} ${question} `).then((answer) => resolve(answer.trim()), reject);
    });
  } finally {
    rl.close();
  }
}

export async function confirm(question: string): Promise<boolean> {
  return /^y(es)?$/i.test(await ask(`${question} ${dim("(y/N)")}`));
}

/** Reads a line without echoing it. */
export async function askSecret(question: string): Promise<string> {
  const { stdin } = process;
  const stdout = promptOut;
  stdout.write(`  ${accent("?")} ${question} `);
  if (!stdin.isTTY) throw new UserError("Can't ask for a secret without a terminal.");
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write("\n");
    };
    const onData = (raw: string) => {
      // Arrow keys and the like arrive as escape sequences: drop them, don't type their letters.
      const chunk = raw.replace(/\u001b(\[[0-9;?]*[ -\/]*[@-~]|O.|.)/g, "");
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return resolve(value);
        }
        if (char === "\u0003") {
          finish();
          return reject(new UserError("Cancelled.", undefined, 130));
        }
        if (char === "\u007f" || char === "\b") {
          if (value) {
            // By character, not UTF-16 unit: an emoji is one keystroke.
            value = Array.from(value).slice(0, -1).join("");
            stdout.write("\b \b");
          }
        } else if (char >= " ") {
          value += char;
          stdout.write("•");
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Picks one of several options by number. */
export async function choose<T>(question: string, options: T[], label: (option: T) => string): Promise<T> {
  promptOut.write(`  ${accent("?")} ${question}\n`);
  options.forEach((option, i) => promptOut.write(`    ${dim(`${i + 1}.`)} ${label(option)}\n`));
  for (;;) {
    const answer = Number(await ask(`Choose 1–${options.length}:`));
    const picked = options[answer - 1];
    if (Number.isInteger(answer) && picked !== undefined) return picked;
  }
}
