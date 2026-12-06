/**
 * The OAuth client the tests sign in as.
 *
 * The relay has no client registration: AI apps identify themselves with a
 * metadata document (CIMD) at a public https address, which a relay running on
 * this computer can't fetch from a test. So the tests put their client where
 * the OAuth library keeps pre-registered ones (`client:<id>` in OAUTH_KV), in
 * the relay's local state, before the relay starts.
 *
 * Plain JavaScript so `node` can run it before `tabwire-relay dev` in the
 * browser tests: node test-clients.mjs <persist-to folder> <KV namespace id>
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_CLIENT_ID = "test-client";

/**
 * Every address the tests sign in through. The relay's own list (redirects.ts) decides
 * which it allows: the last three are refused, though the client lists them.
 */
const REDIRECTS = [
  "http://127.0.0.1:33418/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "https://claude.ai/api/mcp/auth_callback",
  "https://evil.example/callback",
  "https://phish.example/landing",
  "evil-app://callback",
];

/** Writes the test client into a relay's local KV. Run it before the relay starts. */
export function seedTestClients(persistTo, namespaceId) {
  const client = {
    clientId: TEST_CLIENT_ID,
    redirectUris: REDIRECTS,
    clientName: "Integration test",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    registrationDate: Math.floor(Date.now() / 1000),
    tokenEndpointAuthMethod: "none",
  };
  const dir = mkdtempSync(join(tmpdir(), "tabwire-test-clients-"));
  try {
    const file = join(dir, "clients.json");
    writeFileSync(file, JSON.stringify([{ key: `client:${TEST_CLIENT_ID}`, value: JSON.stringify(client) }]));
    // The same Wrangler the relay and the CLI run.
    const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "wrangler-dist", "cli.js");
    execFileSync(process.execPath, ["--no-warnings", wrangler, "kv", "bulk", "put", file, "--namespace-id", namespaceId, "--local", "--persist-to", persistTo], {
      cwd: dir,
      stdio: "pipe",
      env: { ...process.env, NO_COLOR: "1" },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Run as a script: realpath, as Node resolves the main module, so a symlinked path still counts.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [persistTo, namespaceId] = process.argv.slice(2);
  if (!persistTo || !namespaceId) throw new Error("usage: node test-clients.mjs <persist-to folder> <KV namespace id>");
  seedTestClients(persistTo, namespaceId);
}
