import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ToolSpec } from "@tabwire/page/protocol";
import { afterEach, describe, expect, inject, it } from "vitest";
import { authorize, connectPage, enroll, openConsent, registerClient, type FakePage } from "./helpers";

const base = inject("relayUrl");
const passphrase = inject("passphrase");

const TOOLS: ToolSpec[] = [
  {
    name: "echo",
    description: "Echo a message back",
    inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "secret_page_only",
    description: "Has page-only fields",
    inputSchema: { type: "object", properties: {} },
    timeoutMs: 5000,
  },
];

const pages: FakePage[] = [];
afterEach(() => {
  for (const p of pages.splice(0)) p.close();
});

const reply = (text: string) => () => ({ content: [{ type: "text", text }] });

async function mcpClient(app: string, token: string) {
  const client = new Client({ name: "relay-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));
  return client;
}

describe("relay info and discovery", () => {
  it("reports its version with open CORS", async () => {
    const res = await fetch(`${base}/v1/info`);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(await res.json()).toEqual({ name: "tabwire-relay", relayVersion: 1, protocols: [1] });
  });

  it("challenges MCP requests without a token, pointing at the app's metadata", async () => {
    const res = await fetch(`${base}/s/info-app/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/s/info-app/mcp"`);
    const prm = (await (await fetch(`${base}/.well-known/oauth-protected-resource/s/info-app/mcp`)).json()) as Record<string, unknown>;
    expect(prm.resource).toBe(`${base}/s/info-app/mcp`);
    expect(prm.authorization_servers).toEqual([`${base}/s/info-app`]);
  });
});

describe("browser enrollment", () => {
  it("rejects a wrong passphrase and cross-origin posts", async () => {
    expect((await enroll(base, "enroll-app", "wrong")).status).toBe(401);
    const crossSite = await fetch(`${base}/enroll`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ app: "enroll-app", origin: "https://evil.example", passphrase }),
    });
    expect(crossSite.status).toBe(403);
  });

  it("binds the token to the page's origin", async () => {
    const { body } = await enroll(base, "enroll-app", passphrase);
    expect(body.token).toBeTruthy();

    const good = connectPage(base, "enroll-app", body.token!, { tools: TOOLS });
    pages.push(good);
    expect((await good.welcome).ok).toBe(true);
    expect((await good.welcome).connector).toBe(`${base}/s/enroll-app/mcp`);

    const elsewhere = connectPage(base, "enroll-app", body.token!, { tools: TOOLS, origin: "https://copycat.example" });
    pages.push(elsewhere);
    expect(await elsewhere.welcome).toMatchObject({ ok: false, reason: "bad-token" });
  });

  it("forgets this browser on request", async () => {
    const { body } = await enroll(base, "forget-app", passphrase);
    const page = connectPage(base, "forget-app", body.token!, { tools: TOOLS });
    expect((await page.welcome).ok).toBe(true);
    page.send({ type: "forget" });
    expect(await page.closed).toBe(4410);

    const again = connectPage(base, "forget-app", body.token!, { tools: TOOLS });
    pages.push(again);
    expect(await again.welcome).toMatchObject({ ok: false, reason: "bad-token" });
  });
});

describe("authorizing an AI client", () => {
  it("lets the consent form redirect to the client, and nowhere else", async () => {
    const { page } = await openConsent(base, "csp-app");
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self' http://127.0.0.1:33418;");
    const cursor = await openConsent(base, "csp-app", "cursor://anysphere.cursor-mcp/oauth/callback");
    expect(cursor.page.headers.get("content-security-policy")).toContain("form-action 'self' cursor:;");
  });

  it("refuses redirect URIs of unknown clients", async () => {
    const clientId = await registerClient(base, "auth-app", "https://evil.example/callback");
    const url = new URL(`${base}/s/auth-app/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://evil.example/callback",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      state: "s",
      resource: `${base}/s/auth-app/mcp`,
    }).toString();
    const res = await fetch(url, { redirect: "manual" });
    expect(res.status).toBe(403);
  });

  it("signs in Cursor through its app address, but no other app scheme", async () => {
    expect(await authorize(base, "auth-app", passphrase, "cursor://anysphere.cursor-mcp/oauth/callback")).toBeTruthy();
    await expect(openConsent(base, "auth-app", "evil-app://callback")).rejects.toThrow(/authorize page: 403/);
  });

  it("issues a token that works only for its own app", async () => {
    const token = await authorize(base, "auth-app", passphrase);
    const res = await fetch(`${base}/s/other-app/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: "{}",
    });
    expect(res.status).toBe(401);
  });
});

describe("tool calls end to end", () => {
  it("lists cached tools, validates arguments and forwards calls to the page", async () => {
    const app = "e2e-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, {
      tools: TOOLS,
      onCall: (call) => ({
        content: [{ type: "text", text: `echo: ${String(call.arguments.message)}` }],
        structuredContent: { message: call.arguments.message as string, client: call.client.name },
      }),
    });
    pages.push(page);
    expect((await page.welcome).ok).toBe(true);

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect(client.getInstructions()).toContain("Demo App, a web page open in the user's browser");
    expect(client.getInstructions()).toContain("up to 10 s");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "secret_page_only"]);
    expect(tools[1]).not.toHaveProperty("timeoutMs");

    const result = await client.callTool({ name: "echo", arguments: { message: "hi" } });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: "echo: hi" }]);
    expect(result.structuredContent).toEqual({ message: "hi", client: "Integration test" });

    const invalid = await client.callTool({ name: "echo", arguments: { message: 42 } });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.content)).toContain("Invalid arguments");
    await client.close();
  });

  it("keeps serving the tool list while the tab is closed, and says the app isn't open", async () => {
    const app = "closed-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, { tools: TOOLS });
    expect((await page.welcome).ok).toBe(true);
    page.close();
    await page.closed;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect((await client.listTools()).tools).toHaveLength(2);

    const started = Date.now();
    const result = await client.callTool({ name: "echo", arguments: { message: "anyone?" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Demo App isn't open, or the browser paused it");
    expect(JSON.stringify(result.content)).toContain("Waited 10 s");
    await client.close();
  });

  it("delivers a call to a tab that reconnects within the wait", async () => {
    const app = "late-app";
    const { body } = await enroll(base, app, passphrase);
    const first = connectPage(base, app, body.token!, { tools: TOOLS });
    expect((await first.welcome).ok).toBe(true);
    first.close();
    await first.closed;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "late" } });
    setTimeout(() => pages.push(connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("back") })), 2_000);
    const result = await pending;
    expect(result.content).toEqual([{ type: "text", text: "back" }]);
    await client.close();
  });

});

describe("one tab at a time", () => {
  it("keeps the connection with the first tab until another takes it over", async () => {
    const app = "holder-app";
    const { body } = await enroll(base, app, passphrase);
    const a = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("A") });
    pages.push(a);
    expect((await a.welcome).ok).toBe(true);

    // Opening the app in another tab doesn't steal the connection.
    const b = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("B") });
    expect(await b.welcome).toMatchObject({ ok: false, reason: "in-use", connector: `${base}/s/${app}/mcp` });
    expect(await b.closed).toBe(4423);

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "A" }]);

    // Taking over is deliberate, and the other tab is let go.
    const b2 = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("B"), takeOver: true });
    pages.push(b2);
    expect((await b2.welcome).ok).toBe(true);
    expect(await a.closed).toBe(4409);
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "B" }]);
    await client.close();
  });

  it("lets a call finish in the tab that lost the connection", async () => {
    const app = "drain-app";
    const { body } = await enroll(base, app, passphrase);
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 1_500));
      return { content: [{ type: "text", text: "slow A" }] };
    };
    const a = connectPage(base, app, body.token!, { tools: TOOLS, onCall: slow });
    pages.push(a);
    await a.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const running = client.callTool({ name: "echo", arguments: { message: "?" } });
    await new Promise((r) => setTimeout(r, 300));
    const b = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("B"), takeOver: true });
    pages.push(b);
    await b.welcome;

    expect((await running).content).toEqual([{ type: "text", text: "slow A" }]);
    expect(await a.closed).toBe(4409);
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "B" }]);
    await client.close();
  });

  it("gives the connection to the next tab when the tab that had it is gone", async () => {
    const app = "gone-app";
    const { body } = await enroll(base, app, passphrase);
    const a = connectPage(base, app, body.token!, { tools: TOOLS });
    await a.welcome;
    a.close();
    await a.closed;
    const b = connectPage(base, app, body.token!, { tools: TOOLS });
    pages.push(b);
    expect((await b.welcome).ok).toBe(true);
  });
});

describe("surviving sockets that mobile browsers drop silently", () => {
  it("closes a tab's old socket when the same tab reconnects", async () => {
    const app = "replace-app";
    const { body } = await enroll(base, app, passphrase);
    const old = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("old"), tabId: "tab-1" });
    expect((await old.welcome).ok).toBe(true);
    const fresh = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("fresh"), tabId: "tab-1" });
    pages.push(fresh);
    expect((await fresh.welcome).ok).toBe(true);
    expect(await old.closed).toBe(4409);
  });

  it("drops a socket that never acknowledges a call and waits for the tab to come back", async () => {
    const app = "zombie-app";
    const { body } = await enroll(base, app, passphrase);
    const zombie = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "ipad", silent: true });
    await zombie.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const started = Date.now();
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } });
    // The tab wakes up after the relay gave up on its old socket, and reconnects.
    setTimeout(() => pages.push(connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("back"), tabId: "ipad" })), 5_000);
    expect((await pending).content).toEqual([{ type: "text", text: "back" }]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
    expect(await zombie.closed).toBe(4408);
    await client.close();
  });
});
