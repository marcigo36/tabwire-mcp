import { createHash, randomBytes } from "node:crypto";
import WebSocket from "ws";
import type { CallMessage, Catalog, JsonObject, RelayMessage, ToolSpec, WelcomeMessage } from "@tabwire/page/protocol";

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
  /** Every call this page was offered, in order. */
  calls: CallMessage[];
  /** The ids this page ran. */
  runs: string[];
  /** Cancels received, by id. */
  cancels: string[];
  closed: Promise<number>;
  send(message: object): void;
  close(): void;
}

/** What a page remembers about the calls it was offered. Share one between FakePages to model one page reconnecting. */
export type CallMemory = Map<string, { state: "offered" | "running" | "done" | "refused" | "unknown"; answer?: FakeAnswer }> & {
  /** The newest socket of the page this memory belongs to: a result that finishes later goes there, as in the real page. */
  send?: (message: object) => void;
};

/** What the fake page answers: a result object, or an error for a read. */
export type FakeAnswer = { result: JsonObject } | { error: { code: number; message: string } };

export interface PageOptions {
  tools?: ToolSpec[];
  /** The rest of the catalog: resources and prompts. */
  catalog?: Partial<Omit<Catalog, "tools">>;
  /** Answers each call with its result; defaults to "ok". It gets this page, so it can close its socket mid-call. */
  onCall?: (call: CallMessage, page: FakePage) => object | Promise<object>;
  /** Answers each call, result or error; takes precedence over onCall. */
  answer?: (call: CallMessage) => FakeAnswer | Promise<FakeAnswer>;
  /** The page's origin, as the browser would send it. */
  origin?: string;
  /** Defaults to a fresh id: a new tab. */
  tabId?: string;
  /** Ask to take the connection over from another tab. */
  takeOver?: boolean;
  /** A half-open socket: the page never sees calls. */
  silent?: boolean;
  /** Defaults to an empty memory: a freshly loaded page. */
  memory?: CallMemory;
  /** Treat the first `run` as having come too late. */
  refuseFirstRun?: boolean;
  /** Acknowledge offers this much later, like a page busy starting up. */
  ackDelayMs?: number;
}

/** A stand-in for a browser tab running @tabwire/page, following the offer → ack → run → result protocol. */
export function connectPage(base: string, app: string, token: string, options: PageOptions = {}): FakePage {
  const { tools = [], onCall = () => ({ content: [{ type: "text", text: "ok" }] }), origin = PAGE_ORIGIN, memory = new Map() as CallMemory } = options;
  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/v1/page?app=${app}`, { origin });
  let resolveWelcome!: (w: WelcomeMessage) => void;
  const welcome = new Promise<WelcomeMessage>((r) => (resolveWelcome = r));
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  let refuseNext = options.refuseFirstRun ?? false;
  const send = (m: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const page: FakePage = { welcome, calls: [], runs: [], cancels: [], closed, send, close: () => ws.close() };

  ws.on("open", () => {
    memory.send = send;
    const tabId = options.tabId ?? crypto.randomUUID();
    const takeOver = options.takeOver ?? false;
    const catalog: Catalog = { tools, resources: [], resourceTemplates: [], prompts: [], ...options.catalog };
    send({ type: "hello", protocol: 1, app, token, catalog, title: "Demo App", library: { name: "test", version: "0" }, tabId, takeOver });
  });
  ws.on("message", async (data) => {
    const text = data.toString();
    if (text === "pong") return;
    const message = JSON.parse(text) as RelayMessage;
    if (message.type === "welcome") resolveWelcome(message);
    if (message.type === "call") {
      page.calls.push(message);
      if (options.silent) return; // a half-open socket: the page never sees the call
      if (options.ackDelayMs) await new Promise((r) => setTimeout(r, options.ackDelayMs));
      const known = memory.get(message.id);
      if (!known) {
        if (message.asking) {
          memory.set(message.id, { state: "unknown" });
          return send({ type: "ack", id: message.id, state: "unknown" });
        }
        memory.set(message.id, { state: "offered" });
        return send({ type: "ack", id: message.id, state: "new" });
      }
      if (known.state === "offered") known.state = "refused";
      if (known.state === "done") return send({ type: "result", id: message.id, ...known.answer });
      return send({ type: "ack", id: message.id, state: known.state });
    }
    if (message.type === "run") {
      const record = memory.get(message.id);
      if (record?.state !== "offered") return;
      if (refuseNext) {
        refuseNext = false;
        record.state = "refused";
        return send({ type: "ack", id: message.id, state: "refused" });
      }
      record.state = "running";
      page.runs.push(message.id);
      const call = page.calls.find((c) => c.id === message.id)!;
      const answer: FakeAnswer = options.answer ? await options.answer(call) : { result: (await onCall(call, page)) as JsonObject };
      record.state = "done";
      record.answer = answer;
      (memory.send ?? send)({ type: "result", id: message.id, ...answer });
    }
    if (message.type === "cancel") page.cancels.push(message.id);
  });

  return page;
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

const LOCAL_CALLBACK = "http://127.0.0.1:33418/callback";

/** Registers a client and opens the consent page, as an MCP client sends the user there. */
export async function openConsent(base: string, app: string, redirectUri = LOCAL_CALLBACK) {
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
  return { page, html, authUrl, clientId, verifier, resource, redirectUri };
}

/** Walks the whole authorization-code flow the way Claude Code would, typing the passphrase. Returns the token response. */
export async function signIn(base: string, app: string, passphrase: string, callback = LOCAL_CALLBACK) {
  const { authUrl, clientId, verifier, resource, redirectUri } = await openConsent(base, app, callback);
  const submit = await fetch(authUrl, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base },
    body: new URLSearchParams({ decision: "approve", passphrase }).toString(),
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
  return { ...((await token.json()) as { access_token: string; refresh_token: string }), clientId, resource };
}

/** Signs in and returns just the access token. */
export async function authorize(base: string, app: string, passphrase: string, callback = LOCAL_CALLBACK) {
  return (await signIn(base, app, passphrase, callback)).access_token;
}
