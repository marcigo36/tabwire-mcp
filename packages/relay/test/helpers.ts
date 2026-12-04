import { createHash, randomBytes } from "node:crypto";
import WebSocket from "ws";
import type { CallMessage, CallToolResult, RelayMessage, ToolSpec, WelcomeMessage } from "@tabwire/page/protocol";

export const PAGE_ORIGIN = "http://localhost:5173";

export async function enroll(base: string, app: string, passphrase: string, origin = PAGE_ORIGIN) {
  const res = await fetch(`${base}/enroll`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ app, origin, passphrase }),
  });
  return { status: res.status, body: (await res.json()) as { token?: string; error?: string } };
}

export interface FakePage {
  welcome: Promise<WelcomeMessage>;
  closed: Promise<number>;
  send(message: object): void;
  close(): void;
}

/** A stand-in for a browser tab running @tabwire/page. */
export function connectPage(
  base: string,
  app: string,
  token: string,
  tools: ToolSpec[],
  onCall: (call: CallMessage) => CallToolResult | Promise<CallToolResult> = () => ({ content: [{ type: "text", text: "ok" }] }),
  origin = PAGE_ORIGIN,
): FakePage {
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/v1/page?app=${app}`, { origin });
  let resolveWelcome!: (w: WelcomeMessage) => void;
  const welcome = new Promise<WelcomeMessage>((r) => (resolveWelcome = r));
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));

  ws.on("open", () => {
    ws.send(JSON.stringify({ type: "hello", protocol: 1, app, token, tools, title: "Demo App", library: { name: "test", version: "0" } }));
  });
  ws.on("message", async (data) => {
    const text = data.toString();
    if (text === "pong") return;
    const message = JSON.parse(text) as RelayMessage;
    if (message.type === "welcome") resolveWelcome(message);
    if (message.type === "call") {
      const result = await onCall(message);
      ws.send(JSON.stringify({ type: "result", id: message.id, result }));
    }
  });

  return {
    welcome,
    closed,
    send: (m) => ws.send(JSON.stringify(m)),
    close: () => ws.close(),
  };
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function registerClient(base: string, app: string, redirectUri: string) {
  const res = await fetch(`${base}/s/${app}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Integration test",
    }),
  });
  if (!res.ok) throw new Error(`register failed: ${res.status} ${await res.text()}`);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Walks the whole authorization-code flow the way Claude Code would, typing the passphrase. */
export async function authorize(base: string, app: string, passphrase: string) {
  const redirectUri = "http://127.0.0.1:33418/callback";
  const clientId = await registerClient(base, app, redirectUri);
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const resource = `${base}/s/${app}/mcp`;

  const authUrl = new URL(`${base}/s/${app}/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "tools",
    resource,
  }).toString();

  const page = await fetch(authUrl, { redirect: "manual" });
  const html = await page.text();
  if (page.status !== 200) throw new Error(`authorize page: ${page.status} ${html}`);
  const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1];
  if (!handle) throw new Error("no consent handle in page");
  const cookie = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

  const submit = await fetch(authUrl, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: base },
    body: new URLSearchParams({ handle, decision: "approve", passphrase }).toString(),
  });
  const location = submit.headers.get("Location");
  if (submit.status !== 302 || !location) throw new Error(`consent submit: ${submit.status} ${await submit.text()}`);
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error(`no code in ${location}`);

  const token = await fetch(`${base}/s/${app}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: clientId, code_verifier: verifier, resource }).toString(),
  });
  if (!token.ok) throw new Error(`token: ${token.status} ${await token.text()}`);
  return ((await token.json()) as { access_token: string }).access_token;
}
