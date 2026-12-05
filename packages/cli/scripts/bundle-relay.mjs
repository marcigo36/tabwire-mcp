// Bundles the relay Worker into this package, so `npx tabwire-relay` needs nothing else:
// relay/worker.js (the Worker, minified) and relay/settings.json (its Wrangler settings).
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const cli = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const relay = resolve(cli, "../relay");
const root = resolve(cli, "../..");

// npx is a .cmd file on Windows, which needs a shell, and the shell splits arguments at
// spaces (a temp folder under "C:\Users\Jane Doe"), so they're quoted there.
const shell = process.platform === "win32";
const quote = (arg) => (shell && /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
const npx = (args, options) => execFileSync("npx", args.map(quote), { ...options, shell });

// --force: a deleted dist must be rebuilt.
npx(["tsc", "-b", "--force", "packages/page"], { cwd: root, stdio: "inherit" });
const out = mkdtempSync(join(tmpdir(), "tabwire-bundle-"));
try {
  npx(["wrangler", "deploy", "--dry-run", "--minify", "--outdir", out], { cwd: relay, stdio: ["ignore", "ignore", "inherit"] });
  mkdirSync(join(cli, "relay"), { recursive: true });
  copyFileSync(join(out, "index.js"), join(cli, "relay", "worker.js"));
} finally {
  rmSync(out, { recursive: true, force: true });
}

// The deployable settings, minus what's local to this repo or filled in per account.
const { $schema, main, name, kv_namespaces, dev, ...settings } = parseJsonc(readFileSync(join(relay, "wrangler.jsonc"), "utf8"));
const relayVersion = Number(/RELAY_VERSION = (\d+)/.exec(readFileSync(join(relay, "src/env.ts"), "utf8"))?.[1]);
if (!relayVersion) throw new Error("RELAY_VERSION not found in packages/relay/src/env.ts");
writeFileSync(join(cli, "relay", "settings.json"), `${JSON.stringify({ relayVersion, settings }, null, 2)}\n`);
console.log(`Bundled relay version ${relayVersion} into packages/cli/relay`);

/** JSON with // and /* comments, and trailing commas. */
function parseJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}
