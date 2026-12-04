import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { ToolSpec } from "@tabwire/page/protocol";
import { afterEach, describe, expect, inject, it } from "vitest";
import { authorize, connectPage, enroll, registerClient, type FakePage } from "./helpers";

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
    confirm: true,
    timeoutMs: 5000,
  },
];

const pages: FakePage[] = [];
afterEach(() => {
  for (const p of pages.splice(0)) p.close();
});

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

    const good = connectPage(base, "enroll-app", body.token!, TOOLS);
    pages.push(good);
    expect((await good.welcome).ok).toBe(true);
    expect((await good.welcome).connector).toBe(`${base}/s/enroll-app/mcp`);

    const elsewhere = connectPage(base, "enroll-app", body.token!, TOOLS, undefined, "https://copycat.example");
    pages.push(elsewhere);
    expect(await elsewhere.welcome).toMatchObject({ ok: false, reason: "bad-token" });
  });

  it("forgets this browser on request", async () => {
    const { body } = await enroll(base, "forget-app", passphrase);
    const page = connectPage(base, "forget-app", body.token!, TOOLS);
    expect((await page.welcome).ok).toBe(true);
    page.send({ type: "forget" });
    expect(await page.closed).toBe(4410);

    const again = connectPage(base, "forget-app", body.token!, TOOLS);
    pages.push(again);
    expect(await again.welcome).toMatchObject({ ok: false, reason: "bad-token" });
  });
});

describe("authorizing Claude", () => {
  it("refuses redirect URIs other than Claude's and loopback", async () => {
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
    const page = connectPage(base, app, body.token!, TOOLS, (call) => ({
      content: [{ type: "text", text: `echo: ${String(call.arguments.message)}` }],
      structuredContent: { message: call.arguments.message as string, client: call.client.name },
    }));
    pages.push(page);
    expect((await page.welcome).ok).toBe(true);

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["echo", "secret_page_only"]);
    expect(tools[1]).not.toHaveProperty("confirm");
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
    const page = connectPage(base, app, body.token!, TOOLS);
    expect((await page.welcome).ok).toBe(true);
    page.close();
    await page.closed;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    expect((await client.listTools()).tools).toHaveLength(2);

    const started = Date.now();
    const result = await client.callTool({ name: "echo", arguments: { message: "anyone?" } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(9_000);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Demo App isn't open");
    await client.close();
  });

  it("delivers a call to a tab that reconnects within the wait", async () => {
    const app = "late-app";
    const { body } = await enroll(base, app, passphrase);
    const first = connectPage(base, app, body.token!, TOOLS);
    expect((await first.welcome).ok).toBe(true);
    first.close();
    await first.closed;

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    const pending = client.callTool({ name: "echo", arguments: { message: "late" } });
    setTimeout(() => pages.push(connectPage(base, app, body.token!, TOOLS, () => ({ content: [{ type: "text", text: "back" }] }))), 2_000);
    const result = await pending;
    expect(result.content).toEqual([{ type: "text", text: "back" }]);
    await client.close();
  });

  it("calls the tab that reported active most recently", async () => {
    const app = "multi-app";
    const { body } = await enroll(base, app, passphrase);
    const a = connectPage(base, app, body.token!, TOOLS, () => ({ content: [{ type: "text", text: "A" }] }));
    const b = connectPage(base, app, body.token!, TOOLS, () => ({ content: [{ type: "text", text: "B" }] }));
    pages.push(a, b);
    await Promise.all([a.welcome, b.welcome]);

    const client = await mcpClient(app, await authorize(base, app, passphrase));
    a.send({ type: "active" });
    await new Promise((r) => setTimeout(r, 100));
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "A" }]);
    b.send({ type: "active" });
    await new Promise((r) => setTimeout(r, 100));
    expect((await client.callTool({ name: "echo", arguments: { message: "?" } })).content).toEqual([{ type: "text", text: "B" }]);
    await client.close();
  });
});
