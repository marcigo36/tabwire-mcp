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

export const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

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
  ) {
    super(message);
  }
}

/** Runs `work` with a spinner, then marks the step done or failed. */
export async function step<T>(label: string, work: () => Promise<T>, done?: (value: T) => string): Promise<T> {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  const timer = interactive
    ? setInterval(() => process.stdout.write(`\r  ${accent(frames[frame++ % frames.length]!)} ${label}`), 80)
    : undefined;
  if (!interactive) log(`  … ${label}`);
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
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`  ${accent("?")} ${question} `)).trim();
  } finally {
    rl.close();
  }
}

export async function confirm(question: string): Promise<boolean> {
  return /^y(es)?$/i.test(await ask(`${question} ${dim("(y/N)")}`));
}

/** Reads a line without echoing it. */
export async function askSecret(question: string): Promise<string> {
  const { stdin, stdout } = process;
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
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return resolve(value);
        }
        if (char === "\u0003") {
          finish();
          return reject(new UserError("Cancelled."));
        }
        if (char === "\u007f" || char === "\b") {
          if (value) {
            value = value.slice(0, -1);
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
  log(`  ${accent("?")} ${question}`);
  options.forEach((option, i) => log(`    ${dim(`${i + 1}.`)} ${label(option)}`));
  for (;;) {
    const answer = Number(await ask(`Choose 1–${options.length}:`));
    const picked = options[answer - 1];
    if (Number.isInteger(answer) && picked !== undefined) return picked;
  }
}
