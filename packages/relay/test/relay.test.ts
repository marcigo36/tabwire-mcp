import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ToolSpec } from "@tabwire/page/protocol";
import { afterEach, describe, expect, inject, it } from "vitest";
import { authorize, connectPage, enroll, openConsent, type CallMemory, type FakePage } from "./helpers";
import { TEST_CLIENT_ID } from "./test-clients.mjs";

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

  it("refuses redirect addresses the relay doesn't sign in to, even when the client lists them", async () => {
    const clientId = TEST_CLIENT_ID;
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

  it("sends a denial back to the client, with no passphrase needed", async () => {
    const { authUrl } = await openConsent(base, "deny-app");
    const res = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ decision: "deny" }).toString(),
    });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("Location")!);
    expect(location.origin + location.pathname).toBe("http://127.0.0.1:33418/callback");
    expect(location.searchParams.get("error")).toBe("access_denied");
  });

  it("doesn't redirect a malformed request to an address it wouldn't sign in to", async () => {
    const clientId = TEST_CLIENT_ID;
    const url = new URL(`${base}/s/redirect-app/authorize`);
    url.search = new URLSearchParams({ response_type: "bogus", client_id: clientId, redirect_uri: "https://phish.example/landing", state: "s" }).toString();
    const res = await fetch(url, { redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.get("Location")).toBeNull();
  });

  it("warns on the consent page that a link from someone else could connect their account", async () => {
    const { html } = await openConsent(base, "warn-app", "https://claude.ai/api/mcp/auth_callback");
    expect(html).toContain("A link from someone else could connect their account instead.");
  });

  it("shows a wrong passphrase on the consent form itself, ready to try again", async () => {
    const { authUrl } = await openConsent(base, "retry-app");
    const res = await fetch(authUrl, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ decision: "approve", passphrase: "not it" }).toString(),
    });
    expect(res.status).toBe(401);
    const html = await res.text();
    expect(html).toMatch(/<p id="error" class="bad" role="alert">That passphrase isn(&#39;|')t right\.<\/p>/);
    expect(html).toContain('<form method="post">');
    expect(html).toContain('aria-invalid="true"');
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
        content: [{ type: "text", text: `echo: ${String((call.params.arguments as { message: string }).message)}` }],
        structuredContent: { message: (call.params.arguments as { message: string }).message, client: call.client.name },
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
    // Offered, acknowledged, then run: once.
    expect(page.runs).toEqual([page.calls[0]!.id]);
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
    expect(JSON.stringify(result.content)).toContain("Waited 10 s for it; the call didn't run");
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
    let back: FakePage | undefined;
    setTimeout(() => pages.push((back = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("back"), tabId: "ipad" }))), 5_000);
    expect((await pending).content).toEqual([{ type: "text", text: "back" }]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
    expect(await zombie.closed).toBe(4408);
    // Offered again under a fresh id (before `run`, an id is offered to one socket only), and runs once.
    expect(back!.calls[0]!.id).not.toBe(zombie.calls[0]!.id);
    expect(back!.runs).toEqual([back!.calls[0]!.id]);
    expect(zombie.runs).toEqual([]);
    await client.close();
  });
});

describe("each call runs at most once", () => {
  const hang = () => new Promise<never>(() => {});

  it("gets the result from the run when the same page comes back after its socket dropped", async () => {
    const app = "rejoin-app";
    const { body } = await enroll(base, app, passphrase);
    const memory: CallMemory = new Map();
    const first = connectPage(base, app, body.token!, {
      tools: TOOLS,
      tabId: "tab-1",
      memory,
      onCall: async (_call, page) => {
        page.close(); // the socket dies mid-call; the tool still finishes
        await new Promise((r) => setTimeout(r, 300));
        return { content: [{ type: "text", text: "done once" }] };
      },
    });
    await first.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } });
    await first.closed;
    await new Promise((r) => setTimeout(r, 1_000));
    const back = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "tab-1", memory });
    pages.push(back);
    expect((await pending).content).toEqual([{ type: "text", text: "done once" }]);
    expect(first.runs).toHaveLength(1);
    expect(back.runs).toEqual([]);
    await client.close();
  });

  it("doesn't run a call again after a reload, and says it may or may not have taken effect", async () => {
    const app = "reload-app";
    const { body } = await enroll(base, app, passphrase);
    const before = connectPage(base, app, body.token!, {
      tools: TOOLS,
      tabId: "tab-1",
      onCall: (_call, page) => {
        page.close(); // reloaded mid-call: what it did is unknown
        return hang();
      },
    });
    await before.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } });
    await before.closed;
    const after = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "tab-1" }); // fresh memory
    pages.push(after);
    const result = await pending;
    expect(JSON.stringify(result.content)).toContain("may or may not have taken effect");
    expect(after.calls).toHaveLength(1); // asked what happened
    expect(after.runs).toEqual([]); // and never told to run it
    await client.close();
  });

  it("waits for a long call that's still running when its tab comes back, without dropping the tab again", async () => {
    const app = "long-call-app";
    const { body } = await enroll(base, app, passphrase);
    const memory: CallMemory = new Map();
    const tools = [...TOOLS, { name: "slow_save", description: "Saves slowly", inputSchema: { type: "object" }, timeoutMs: 15_000 }];
    const first = connectPage(base, app, body.token!, {
      tools,
      tabId: "tab-1",
      memory,
      onCall: async (_call, page) => {
        page.close(); // the socket drops while a slow save runs
        await new Promise((r) => setTimeout(r, 7_000));
        return { content: [{ type: "text", text: "saved" }] };
      },
    });
    await first.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "slow_save", arguments: {} });
    await first.closed;
    const back = connectPage(base, app, body.token!, { tools, tabId: "tab-1", memory });
    pages.push(back);
    let backClosed = false;
    void back.closed.then(() => (backClosed = true));
    expect((await pending).content).toEqual([{ type: "text", text: "saved" }]);
    expect(backClosed).toBe(false); // asked, answered "running", and left alone
    expect(back.calls).toHaveLength(1);
    await client.close();
  });

  it("says a tool ran but returned a malformed result, instead of blaming the arguments", async () => {
    const app = "malformed-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, { tools: TOOLS, onCall: () => ({ content: [{ type: "text", text: 5 }] }) });
    pages.push(page);
    await page.welcome;
    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const result = await client.callTool({ name: "echo", arguments: { message: "?" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("The tool ran, but the page returned a malformed result");
    await client.close();
  });

  it("doesn't run it again when the reloaded page is slow, drops, and is asked a second time", async () => {
    const app = "slow-reload-app";
    const { body } = await enroll(base, app, passphrase);
    const before = connectPage(base, app, body.token!, {
      tools: TOOLS,
      tabId: "tab-1",
      onCall: (_call, page) => {
        page.close(); // reloaded mid-call
        return hang();
      },
    });
    await before.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } });
    await before.closed;
    // The new page load is busy starting up: its answer comes after the relay gave up on that socket.
    const memory: CallMemory = new Map();
    const slow = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "tab-1", memory, ackDelayMs: 5_000 });
    expect(await slow.closed).toBe(4408);
    await new Promise((r) => setTimeout(r, 1_500)); // its late answer lands in its memory
    const again = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "tab-1", memory });
    pages.push(again);
    const result = await pending;
    expect(JSON.stringify(result.content)).toContain("may or may not have taken effect");
    expect(again.runs).toEqual([]);
    expect(slow.runs).toEqual([]);
    await client.close();
  });

  it("gives an offer that hasn't started to the tab that takes over", async () => {
    const app = "release-app";
    const { body } = await enroll(base, app, passphrase);
    const old = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("old tab"), ackDelayMs: 1_500 });
    await old.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } });
    await new Promise((r) => setTimeout(r, 400));
    const used = connectPage(base, app, body.token!, { tools: TOOLS, onCall: reply("tab in use"), takeOver: true });
    pages.push(used);
    expect((await pending).content).toEqual([{ type: "text", text: "tab in use" }]);
    await new Promise((r) => setTimeout(r, 1_500));
    expect(old.runs).toEqual([]);
    expect(old.cancels).toHaveLength(1);
    await client.close();
  });

  it("doesn't run a call whose tool changed while it waited for the tab", async () => {
    const app = "changed-tool-app";
    const { body } = await enroll(base, app, passphrase);
    const v1 = connectPage(base, app, body.token!, { tools: TOOLS });
    await v1.welcome;
    v1.close();
    await v1.closed;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "for v1" } });
    await new Promise((r) => setTimeout(r, 500));
    const changed = TOOLS.map((t) => (t.name === "echo" ? { ...t, inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } : t));
    const v2 = connectPage(base, app, body.token!, { tools: changed });
    pages.push(v2);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("changed while the call waited");
    expect(v2.runs).toEqual([]);
    await client.close();
  });

  it("starts over when the page refuses a run that came too late", async () => {
    const app = "late-run-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, { tools: TOOLS, refuseFirstRun: true, onCall: reply("second try") });
    pages.push(page);
    await page.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "second try" }]);
    expect(page.calls).toHaveLength(2);
    expect(page.calls[1]!.id).not.toBe(page.calls[0]!.id);
    expect(page.runs).toEqual([page.calls[1]!.id]);
    await client.close();
  });

  it("says a call that ran out of time may or may not have taken effect, and cancels it in the page", async () => {
    const app = "slow-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, { tools: TOOLS, onCall: hang });
    pages.push(page);
    await page.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const started = Date.now();
    const result = await client.callTool({ name: "secret_page_only", arguments: {} }, { timeout: 30_000 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(6_000); // the 5 s timeout, then at least the run window
    expect(JSON.stringify(result.content)).toContain("didn't finish within 5 s. It may or may not have taken effect");
    expect(page.cancels).toEqual([page.calls[0]!.id]);
    await client.close();
  });

  it("never starts a call the AI client gave up on", async () => {
    const app = "gave-up-app";
    const { body } = await enroll(base, app, passphrase);
    const asleep = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "ipad", silent: true });
    await asleep.welcome;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const abort = new AbortController();
    const pending = client.callTool({ name: "echo", arguments: { message: "?" } }, { signal: abort.signal }).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 1_000));
    abort.abort();
    expect(await pending).toBeInstanceOf(Error);
    // The tab wakes up well within the 10 s the call would have waited, on a new socket.
    asleep.close();
    await asleep.closed;
    const back = connectPage(base, app, body.token!, { tools: TOOLS, tabId: "ipad" });
    pages.push(back);
    await back.welcome;
    await new Promise((r) => setTimeout(r, 2_000));
    expect(back.calls).toEqual([]);
    await client.close();
  });
});

describe("malformed entries and 2026-era clients", () => {
  it("drops a malformed tool alone, instead of every tool failing at the AI client", async () => {
    const app = "malformed-tool-app";
    const { body } = await enroll(base, app, passphrase);
    const broken = { name: "broken", description: "Bad icons", inputSchema: { type: "object" }, icons: ["/icon.png"] } as unknown as ToolSpec;
    const page = connectPage(base, app, body.token!, { tools: [...TOOLS, broken] });
    pages.push(page);
    await page.welcome;
    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["echo", "secret_page_only"]);
    await client.close();
  });

  it("serves a 2026-era AI client end to end", async () => {
    const app = "modern-client-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, {
      tools: TOOLS,
      catalog: { resources: [{ uri: "note://1", name: "Note 1" }] },
      answer: (call) =>
        call.method === "resources/read" ? { result: { contents: [{ uri: "note://1", text: "hi" }] } } : { result: { content: [{ type: "text", text: "modern" }] } },
    });
    pages.push(page);
    await page.welcome;
    const client = new Client({ name: "relay-test", version: "0.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));
    expect(client.getProtocolEra()).toBe("modern");
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "modern" }]);
    expect((await client.readResource({ uri: "note://1" })).contents).toEqual([{ uri: "note://1", text: "hi" }]);
    await client.close();
  });
});

describe("limits", () => {
  it("refuses a catalog too large to store, with a reason the page can show", async () => {
    const app = "huge-app";
    const { body } = await enroll(base, app, passphrase);
    const resources = Array.from({ length: 450 }, (_, i) => ({ uri: `note://${i}`, name: `Note ${i}`, description: "x".repeat(3_000) }));
    const page = connectPage(base, app, body.token!, { tools: TOOLS, catalog: { resources } });
    expect(await page.welcome).toMatchObject({ ok: false, reason: "too-large" });
  });

  it("has no client registration: AI apps identify themselves with a metadata document", async () => {
    const metadata = (await (await fetch(`${base}/.well-known/oauth-authorization-server/s/reg-app`)).json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata).not.toHaveProperty("registration_endpoint");
    const res = await fetch(`${base}/s/reg-app/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:33418/callback"], client_name: "Someone" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("resources and prompts", () => {
  const catalog = {
    resources: [{ uri: "note://1", name: "Note 1", mimeType: "text/plain" }],
    resourceTemplates: [{ uriTemplate: "note://{id}", name: "note" }],
    prompts: [{ name: "greet", description: "Greet someone" }],
  };

  it("forwards reads to the tab, and lists them from the cache while it's closed", async () => {
    const app = "reads-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, {
      tools: TOOLS,
      catalog,
      answer: (call) => {
        if (call.method === "resources/read") {
          return call.params.uri === "note://1"
            ? { result: { contents: [{ uri: "note://1", mimeType: "text/plain", text: "Ayla's backstory" }] } }
            : { error: { code: -32002, message: `Resource ${String(call.params.uri)} not found` } };
        }
        return { result: { messages: [{ role: "user", content: { type: "text", text: "Hello!" } }] } };
      },
    });
    expect((await page.welcome).ok).toBe(true);

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect(client.getServerCapabilities()).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    expect(client.getServerCapabilities()).not.toHaveProperty("completions");
    expect((await client.readResource({ uri: "note://1" })).contents).toEqual([{ uri: "note://1", mimeType: "text/plain", text: "Ayla's backstory" }]);
    // The page's error reaches the AI client with its message; the SDK sends "not found" as -32602, as the 2026-07-28 spec requires.
    await expect(client.readResource({ uri: "note://2" })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("note://2 not found") });
    expect((await client.getPrompt({ name: "greet" })).messages).toEqual([{ role: "user", content: { type: "text", text: "Hello!" } }]);
    expect(page.calls.map((c) => c.method)).toEqual(["resources/read", "resources/read", "prompts/get"]);

    page.close();
    await page.closed;
    expect((await client.listResources()).resources).toEqual(catalog.resources);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual(catalog.resourceTemplates);
    expect((await client.listPrompts()).prompts).toEqual(catalog.prompts);
    await client.close();
  });

  it("always declares resources and prompts, with empty lists for a tools-only page", async () => {
    const app = "tools-only-app";
    const { body } = await enroll(base, app, passphrase);
    const page = connectPage(base, app, body.token!, { tools: TOOLS });
    pages.push(page);
    await page.welcome;
    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const capabilities = client.getServerCapabilities();
    expect(capabilities).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    expect(capabilities).not.toHaveProperty("completions");
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    await client.close();
  });
});
