import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { authorize, connectPage, enroll, openConsent } from "./helpers";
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

describe("changing the passphrase", () => {
  it("locks out every browser and every AI connection", { timeout: 120_000 }, async () => {
    const app = "rotate-app";
    relay = await startRelay(PORT, "first-passphrase", stateDir);
    const { body } = await enroll(relay.url, app, "first-passphrase");
    const page = connectPage(relay.url, app, body.token!);
    expect((await page.welcome).ok).toBe(true);
    page.close();
    const claudeToken = await authorize(relay.url, app, "first-passphrase");
    expect(await mcpStatus(relay.url, app, claudeToken)).toBe(200);

    await relay.stop();
    relay = await startRelay(PORT, "second-passphrase", stateDir);

    const browser = connectPage(relay.url, app, body.token!);
    expect(await browser.welcome).toMatchObject({ ok: false, reason: "bad-token" });
    expect(await mcpStatus(relay.url, app, claudeToken)).toBe(401);
    expect((await enroll(relay.url, app, "first-passphrase")).status).toBe(401);
    // The consent page no longer lists the browser enrolled with the old passphrase.
    expect((await openConsent(relay.url, app)).html).toContain("No browser is connected to this app yet");

    // The new passphrase connects both again.
    const fresh = await enroll(relay.url, app, "second-passphrase");
    const again = connectPage(relay.url, app, fresh.body.token!);
    expect((await again.welcome).ok).toBe(true);
    again.close();
    expect(await mcpStatus(relay.url, app, await authorize(relay.url, app, "second-passphrase"))).toBe(200);
  });
});
