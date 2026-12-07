import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { authorize, connectPage, enroll, signIn } from "./helpers";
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
