import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startRelay, type RunningRelay } from "./relay-process";

const PORT = 8795;
const stateDir = mkdtempSync(join(tmpdir(), "tabwire-registrations-test-"));
let relay: RunningRelay | undefined;

afterAll(async () => {
  await relay?.stop();
  rmSync(stateDir, { recursive: true, force: true });
});

const register = (base: string, n: number) =>
  fetch(`${base}/s/cap-app/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [`http://127.0.0.1:${40000 + n}/callback`], token_endpoint_auth_method: "none", client_name: `client ${n}` }),
  });

describe("the daily cap on client registrations", () => {
  it("refuses registrations once the day's are used up", { timeout: 120_000 }, async () => {
    relay = await startRelay(PORT, "cap-test-passphrase", stateDir);
    for (let n = 0; n < 100; n++) expect((await register(relay.url, n)).status).toBe(201);
    const refused = await register(relay.url, 100);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_client_metadata");
  });
});
