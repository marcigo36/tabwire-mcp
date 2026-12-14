import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// The CLI's own codes, so the two packages can't drift apart.
import { CODE_MINUTES, codeKey, generateCode } from "../../cli/src/code";
import { authorize, connectPage, enroll, openConsent, signIn, type OwnerKey } from "./helpers";
import { startRelay, type RunningRelay } from "./relay-process";

const PORT = 8796;
const stateDir = mkdtempSync(join(tmpdir(), "tabwire-passphrase-test-"));
let relay: RunningRelay | undefined;

afterAll(async () => {
  await relay?.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

const mcpStatus = async (base: string, app: string, token: string) =>
  (
    await fetch(`${base}/s/${app}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
  ).status;

describe("a relay without its passphrase", () => {
  it("turns browsers away for now, without forgetting them", { timeout: 120_000 }, async () => {
    const app = "unset-app";
    relay = await startRelay(PORT, "kept-passphrase", stateDir);
    const { body } = await enroll(relay.url, app, "kept-passphrase");
    await relay.stop();

    // A deploy without the secret (by hand, not with the CLI).
    relay = await startRelay(PORT, "", stateDir);
    const turnedAway = connectPage(relay.url, app, body.token!);
    expect(await turnedAway.closed).toBe(4503);
    await relay.stop();

    // With the secret back, the same browser connects as before.
    relay = await startRelay(PORT, "kept-passphrase", stateDir);
    const back = connectPage(relay.url, app, body.token!);
    expect((await back.welcome).ok).toBe(true);
    back.close();
    await relay.stop();
    relay = undefined;
  });
});

describe("changing the passphrase", () => {
  it("locks out every browser and every AI connection", { timeout: 120_000 }, async () => {
    const app = "rotate-app";
    relay = await startRelay(PORT, "first-passphrase", stateDir);
    const { body } = await enroll(relay.url, app, "first-passphrase");
    const page = connectPage(relay.url, app, body.token!);
    expect((await page.welcome).ok).toBe(true);
    page.close();
    const tokens = await signIn(relay.url, app, "first-passphrase");
    const claudeToken = tokens.access_token;
    expect(await mcpStatus(relay.url, app, claudeToken)).toBe(200);

    await relay.stop();
    relay = await startRelay(PORT, "second-passphrase", stateDir);

    const browser = connectPage(relay.url, app, body.token!);
    expect(await browser.welcome).toMatchObject({ ok: false, reason: "bad-token" });
    expect(await mcpStatus(relay.url, app, claudeToken)).toBe(401);
    expect((await enroll(relay.url, app, "first-passphrase")).status).toBe(401);
    // Nor can the old grant be refreshed: the client has to sign in again.
    const refresh = await fetch(`${relay.url}/s/${app}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: tokens.clientId, resource: tokens.resource }).toString(),
    });
    expect(refresh.status).toBe(400);
    expect(((await refresh.json()) as { error: string }).error).toBe("invalid_grant");

    // The new passphrase connects both again.
    const fresh = await enroll(relay.url, app, "second-passphrase");
    const again = connectPage(relay.url, app, fresh.body.token!);
    expect((await again.welcome).ok).toBe(true);
    again.close();
    expect(await mcpStatus(relay.url, app, await authorize(relay.url, app, "second-passphrase"))).toBe(200);
  });
});

/**
 * Saves a code in the running relay's local KV the way `tabwire-relay code` does on
 * Cloudflare: tied to the Worker version that's live. Every start is a new version.
 */
function saveCode(running: RunningRelay, code: string, dir = stateDir) {
  const wrangler = join(dirname(createRequire(import.meta.url).resolve("wrangler/package.json")), "wrangler-dist", "cli.js");
  const args = ["kv", "key", "put", codeKey(code, running.version), new Date().toISOString(), "--namespace-id", "00000000000000000000000000000000"];
  execFileSync(process.execPath, ["--no-warnings", wrangler, ...args, "--ttl", String(CODE_MINUTES * 60), "--local", "--persist-to", join(dir, "state")], {
    cwd: join(import.meta.dirname, ".."),
    stdio: "pipe",
    env: { ...process.env, NO_COLOR: "1" },
  });
}

describe("a code from tabwire-relay code", () => {
  it("connects browsers and AI apps in place of the passphrase, signing nobody out", { timeout: 120_000 }, async () => {
    await relay?.stop();
    const app = "code-app";
    relay = await startRelay(PORT, "remembered-passphrase", stateDir);
    const before = await enroll(relay.url, app, "remembered-passphrase");

    const code = generateCode();
    expect(code).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}$/);
    saveCode(relay, code);

    // Typed the way a person might: capitals, a space for the dash.
    const typed = code.toUpperCase().replace("-", " ");
    const { status, body } = await enroll(relay.url, app, { code: typed });
    expect(status).toBe(200);
    const page = connectPage(relay.url, app, body.token!);
    expect((await page.welcome).ok).toBe(true);
    page.close();
    // The same code signs an AI app in too, and the browser connected before still works.
    expect(await mcpStatus(relay.url, app, await authorize(relay.url, app, { code }))).toBe(200);
    const earlier = connectPage(relay.url, app, before.body.token!);
    expect((await earlier.welcome).ok).toBe(true);
    earlier.close();

    const post = (body: object) =>
      fetch(`${relay!.url}/enroll`, { method: "POST", headers: { "Content-Type": "application/json", Origin: relay!.url }, body: JSON.stringify({ app, origin: "http://localhost:5173", ...body }) });
    // "I lost my passphrase" decides which key counts, whatever the other field holds: with it ticked, the code,
    // beside an old passphrase a password manager filled in; without, the passphrase, beside a code typed before.
    expect((await post({ lost: true, passphrase: "an-old-passphrase", code })).status).toBe(200);
    expect((await post({ passphrase: "remembered-passphrase", code: "abcd-efgh" })).status).toBe(200);
    const noCode = await post({ lost: true, passphrase: "remembered-passphrase" });
    expect(noCode.status).toBe(400);
    expect(await noCode.json()).toMatchObject({ error: "Enter the code.", field: "code" });
    const wrongPassphrase = await enroll(relay.url, app, "not-it");
    expect(wrongPassphrase).toMatchObject({ status: 401, body: { field: "passphrase", error: "That passphrase isn't right." } });

    // A code the CLI never made is refused, next to the code's field.
    const wrong = await enroll(relay.url, app, { code: "abcd-efgh" });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toMatchObject({ field: "code", error: "That code isn't right or has run out. Run npx tabwire-relay code for a new one." });
    expect((await enroll(relay.url, app, { code: "not a code at all" })).body.field).toBe("code");

    // The sign-in page: the box starts unticked. A passphrase counts even with a code left in the hidden field.
    const consent = await openConsent(relay.url, app);
    expect(consent.html).toContain('<input type="checkbox" id="lost" name="lost" value="yes">');
    expect(consent.html).toContain("npx tabwire-relay code");
    const submit = async (fields: Record<string, string>) => {
      const { authUrl } = await openConsent(relay!.url, app);
      return fetch(authUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ decision: "approve", ...fields }).toString(),
      });
    };
    expect((await submit({ passphrase: "remembered-passphrase", code: "abcd-efgh" })).status).toBe(302);
    // An empty code keeps the box ticked and asks for the code.
    const empty = await submit({ lost: "yes", code: " ", passphrase: "remembered-passphrase" });
    expect(empty.status).toBe(400);
    const emptyHtml = await empty.text();
    expect(emptyHtml).toContain('<input type="checkbox" id="lost" name="lost" value="yes" checked>');
    expect(emptyHtml).toContain('<p id="code-error" class="bad" role="alert">Enter the code.</p>');
    // A refused code comes back with the box ticked and the reason under the code.
    const refused = await submit({ lost: "yes", code: "abcd-efgh" });
    expect(refused.status).toBe(401);
    const html = await refused.text();
    expect(html).toContain('<input type="checkbox" id="lost" name="lost" value="yes" checked>');
    expect(html).toMatch(/<p id="code-error" class="bad" role="alert">That code isn(&#39;|')t right/);
  });
});

describe("a new passphrase", () => {
  it("ends the codes made before it, like everyone's connections", { timeout: 120_000 }, async () => {
    await relay?.stop();
    const app = "rotated-app";
    relay = await startRelay(PORT, "before-rotation", stateDir);
    const code = generateCode();
    saveCode(relay, code);
    expect((await enroll(relay.url, app, { code })).status).toBe(200);
    await relay.stop();

    // Changing the secret deploys a new Worker version; locally, so does a restart.
    relay = await startRelay(PORT, "after-rotation", stateDir);
    const refused = await enroll(relay.url, app, { code });
    expect(refused.status).toBe(401);
    expect(refused.body.field).toBe("code");
    await expect(signIn(relay.url, app, { code })).rejects.toThrow(/consent submit: 401/);
    expect((await enroll(relay.url, app, "after-rotation")).status).toBe(200);
  });
});

describe("the lockout", () => {
  /** Runs `body` against a relay of its own: the tests above left wrong tries in theirs. */
  async function withFreshRelay(body: (dir: string, running: RunningRelay) => Promise<void>) {
    await relay?.stop();
    const dir = mkdtempSync(join(tmpdir(), "tabwire-lockout-test-"));
    try {
      relay = await startRelay(PORT, "guarded-passphrase", dir);
      await body(dir, relay);
    } finally {
      await relay?.stop();
      relay = undefined;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const statuses = async (base: string, keys: OwnerKey[]) =>
    (await Promise.all(keys.map((key) => enroll(base, "lockout-app", key)))).map((r) => r.status).sort();

  it("counts wrong codes with wrong passphrases, ten per 15 minutes, and never a right one", { timeout: 120_000 }, () =>
    withFreshRelay(async (dir, { url }) => {
      const code = generateCode();
      saveCode(relay!, code, dir);
      for (let i = 0; i < 5; i++) expect((await enroll(url, "lockout-app", "a-wrong-passphrase")).status).toBe(401);
      for (let i = 0; i < 4; i++) expect((await enroll(url, "lockout-app", { code: generateCode() })).status).toBe(401);
      // One try left: the right code and the right passphrase at once both get in, the code
      // isn't counted even while KV looks it up, and the one try is still there.
      expect(await statuses(url, [{ code }, "guarded-passphrase"])).toEqual([200, 200]);
      // Codes that can't be right (wrong length, a letter no code has) are refused without counting.
      for (const typo of ["k7qd-m2x", "k7qd-m2xo", "k7qd-m2x1l"]) expect((await enroll(url, "lockout-app", { code: typo })).status).toBe(401);
      expect((await enroll(url, "lockout-app", { code: generateCode() })).status).toBe(401);

      // Locked: even the right code and the right passphrase wait.
      const locked = await enroll(url, "lockout-app", { code });
      expect(locked.status).toBe(429);
      expect(locked.body.error).toMatch(/Too many wrong tries\. Try again in \d+ min\./);
      expect((await enroll(url, "lockout-app", "guarded-passphrase")).status).toBe(429);
    }));

  it("takes no more than ten wrong tries from a burst of guesses", { timeout: 120_000 }, () =>
    withFreshRelay(async (_dir, { url }) => {
      for (let i = 0; i < 3; i++) await enroll(url, "lockout-app", "a-wrong-passphrase");
      // Each guess a different code, as an attacker's would be, while each waits on KV. Locally KV
      // often answers before the next request arrives, so a lockout that let guesses past the count
      // during that wait (Dec 12 review) fails here in most runs, not all; a correct one never does.
      const burst = await statuses(url, Array.from({ length: 60 }, () => ({ code: generateCode() })));
      expect(burst.filter((s) => s === 401)).toHaveLength(7);
      expect(burst.filter((s) => s === 429)).toHaveLength(53);
    }));
});
