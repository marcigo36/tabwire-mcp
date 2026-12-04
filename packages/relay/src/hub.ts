import { DurableObject } from "cloudflare:workers";
import {
  CloseCode,
  DEFAULT_CALL_TIMEOUT_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MAX_CALL_TIMEOUT_MS,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  isRecord,
  type CallMessage,
  type CallToolResult,
  type CallingClient,
  type JsonObject,
  type PageMessage,
  type RelayMessage,
  type ToolSpec,
} from "@tabwire/page/protocol";
import { randomToken, sha256Hex } from "./crypto";
import { RELAY_VERSION, type Env } from "./env";

/** How long a call waits for a tab to (re)connect before answering "not open". */
const TAB_WAIT_MS = 10_000;
/** Sockets that never send a valid hello are closed after this long. */
const HELLO_DEADLINE_MS = 10_000;
/** Per-app rate limit on tool calls. */
const RATE_LIMIT = { calls: 60, windowMs: 60_000 };
const MAX_TOOLS = 200;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

interface Attachment {
  origin: string;
  ready: boolean;
  connectedAt: number;
  activeAt: number;
  tokenHash?: string;
}

interface PendingCall {
  ws: WebSocket;
  resolve: (result: CallToolResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface HubStatus {
  tabs: number;
  enrolled: number;
  tools: number;
}

/**
 * One per app (named by app id). Holds the sockets of the app's open tabs,
 * forwards calls to the most recently active one, and remembers the app's
 * tools while every tab is closed. Tool arguments and results pass through
 * memory only; nothing about them is stored.
 */
export class AppHub extends DurableObject<Env> {
  private readonly sql: SqlStorage;
  private readonly pending = new Map<string, PendingCall>();
  private readonly tabWaiters = new Set<() => void>();
  private recentCalls: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS enrollments (
        token_hash TEXT PRIMARY KEY,
        origin TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
    `);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
  }

  // ── Page sockets ───────────────────────────────────────────────────────────

  /** WebSocket upgrade, forwarded by the Worker with the app's connector address. */
  async fetch(request: Request): Promise<Response> {
    const origin = request.headers.get("Origin");
    if (request.headers.get("Upgrade") !== "websocket" || !origin) {
      return new Response("Expected a browser WebSocket upgrade", { status: 426 });
    }
    const connector = request.headers.get("X-Tabwire-Connector");
    if (connector) this.setMeta("connector", connector);

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = { origin, ready: false, connectedAt: Date.now(), activeAt: 0 };
    server.serializeAttachment(attachment);
    await this.scheduleHelloCheck();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return ws.close(CloseCode.ProtocolError, "Text frames only");
    if (raw.length > MAX_MESSAGE_BYTES) return ws.close(CloseCode.TooLarge, "Message too large");

    let message: PageMessage;
    try {
      message = JSON.parse(raw) as PageMessage;
    } catch {
      return ws.close(CloseCode.ProtocolError, "Invalid JSON");
    }
    if (!isRecord(message)) return ws.close(CloseCode.ProtocolError, "Expected an object");

    const attachment = ws.deserializeAttachment() as Attachment;
    if (message.type === "hello") return this.onHello(ws, attachment, message);
    if (!attachment.ready) return ws.close(CloseCode.Unauthorized, "Say hello first");

    switch (message.type) {
      case "tools":
        this.storeTools(message.tools);
        return;
      case "active":
        ws.serializeAttachment({ ...attachment, activeAt: Date.now() } satisfies Attachment);
        return;
      case "result": {
        const call = this.pending.get(message.id);
        if (call && call.ws === ws) {
          this.pending.delete(message.id);
          clearTimeout(call.timer);
          call.resolve(sanitizeResult(message.result));
        }
        return;
      }
      case "forget":
        if (attachment.tokenHash) this.sql.exec("DELETE FROM enrollments WHERE token_hash = ?", attachment.tokenHash);
        return ws.close(CloseCode.Forgotten, "Enrollment removed");
      default:
        return ws.close(CloseCode.ProtocolError, "Unknown message type");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.failCallsOn(ws);
    // Complete the close handshake. 1005/1006/1015 are reserved and can't be sent back.
    const echo = code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
    try {
      ws.close(echo, reason);
    } catch {
      // already closed
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.failCallsOn(ws);
  }

  /** Closes sockets that connected but never completed a valid hello. */
  async alarm(): Promise<void> {
    const now = Date.now();
    let waiting = false;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      if (a.ready) continue;
      if (now - a.connectedAt >= HELLO_DEADLINE_MS) ws.close(CloseCode.Unauthorized, "No hello");
      else waiting = true;
    }
    if (waiting) await this.ctx.storage.setAlarm(now + HELLO_DEADLINE_MS);
  }

  private async scheduleHelloCheck(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + HELLO_DEADLINE_MS);
    }
  }

  private async onHello(ws: WebSocket, attachment: Attachment, hello: Extract<PageMessage, { type: "hello" }>) {
    const connector = this.getMeta("connector") ?? "";
    const reject = (reason: "bad-token" | "unsupported-protocol" | "bad-hello") => {
      this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, ok: false, reason, connector });
      ws.close(CloseCode.Unauthorized, reason);
    };

    if (hello.protocol !== PROTOCOL_VERSION) return reject("unsupported-protocol");
    if (typeof hello.token !== "string" || !Array.isArray(hello.tools)) return reject("bad-hello");

    const tokenHash = await sha256Hex(hello.token);
    const enrollment = this.sql
      .exec<{ origin: string }>("SELECT origin FROM enrollments WHERE token_hash = ?", tokenHash)
      .toArray()[0];
    // The Origin header is set by the browser, so a token copied to another site is useless.
    if (!enrollment || enrollment.origin !== attachment.origin) return reject("bad-token");

    this.sql.exec("UPDATE enrollments SET last_seen = ? WHERE token_hash = ?", Date.now(), tokenHash);
    if (typeof hello.title === "string" && hello.title) this.setMeta("title", hello.title.slice(0, 200));
    this.storeTools(hello.tools);

    ws.serializeAttachment({ ...attachment, ready: true, tokenHash } satisfies Attachment);
    this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, ok: true, connector });
    for (const wake of this.tabWaiters) wake();
  }

  // ── RPC from the Worker ────────────────────────────────────────────────────

  listTools(): ToolSpec[] {
    const raw = this.getMeta("tools");
    return raw ? (JSON.parse(raw) as ToolSpec[]) : [];
  }

  appTitle(): string | undefined {
    return this.getMeta("title");
  }

  async callTool(name: string, args: JsonObject, client: CallingClient, app: string): Promise<CallToolResult> {
    const now = Date.now();
    this.recentCalls = this.recentCalls.filter((t) => now - t < RATE_LIMIT.windowMs);
    if (this.recentCalls.length >= RATE_LIMIT.calls) {
      return errorResult(`Too many calls to ${this.displayName(app)}: at most ${RATE_LIMIT.calls} a minute. Wait a minute before trying again.`);
    }
    this.recentCalls.push(now);

    const tool = this.listTools().find((t) => t.name === name);
    if (!tool) return errorResult(`Unknown tool "${name}". The page no longer offers it; list the tools again.`);

    const ws = this.activeTab() ?? (await this.waitForTab(TAB_WAIT_MS));
    if (!ws) {
      const title = this.displayName(app);
      return errorResult(
        `${title} isn't open. Ask the user to open it and keep it in front, in split screen on a phone or iPad.`,
      );
    }

    const timeoutMs = clampTimeout(tool);
    const id = crypto.randomUUID();
    return new Promise<CallToolResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.send(ws, { type: "cancel", id });
        resolve(errorResult(`${this.displayName(app)} didn't answer within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs);
      this.pending.set(id, { ws, resolve, timer });
      const call: CallMessage = { type: "call", id, name, arguments: args, client, timeoutMs };
      this.send(ws, call);
    });
  }

  async enroll(origin: string, label: string): Promise<string> {
    const token = randomToken();
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO enrollments (token_hash, origin, label, created_at, last_seen) VALUES (?, ?, ?, ?, ?)",
      await sha256Hex(token),
      origin,
      label.slice(0, 200),
      now,
      now,
    );
    return token;
  }

  enrolledOrigins(): string[] {
    return this.sql
      .exec<{ origin: string }>("SELECT DISTINCT origin FROM enrollments ORDER BY origin")
      .toArray()
      .map((r) => r.origin);
  }

  /** Removes every enrollment and disconnects every tab. */
  revokeAll(): void {
    this.sql.exec("DELETE FROM enrollments");
    for (const ws of this.ctx.getWebSockets()) ws.close(CloseCode.Unauthorized, "Enrollments revoked");
  }

  status(): HubStatus {
    const enrolled = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM enrollments").one().n;
    const tabs = this.ctx.getWebSockets().filter((ws) => (ws.deserializeAttachment() as Attachment).ready).length;
    return { tabs, enrolled, tools: this.listTools().length };
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** The ready tab that reported `active` most recently (ties: the newest connection). */
  private activeTab(): WebSocket | undefined {
    let best: { ws: WebSocket; a: Attachment } | undefined;
    for (const ws of this.ctx.getWebSockets()) {
      // A socket the page just closed can linger here until webSocketClose runs.
      if (ws.readyState !== WebSocket.OPEN) continue;
      const a = ws.deserializeAttachment() as Attachment;
      if (!a.ready) continue;
      if (!best || a.activeAt > best.a.activeAt || (a.activeAt === best.a.activeAt && a.connectedAt > best.a.connectedAt)) {
        best = { ws, a };
      }
    }
    return best?.ws;
  }

  private waitForTab(ms: number): Promise<WebSocket | undefined> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.tabWaiters.delete(done);
        resolve(this.activeTab());
      };
      const timer = setTimeout(done, ms);
      this.tabWaiters.add(done);
    });
  }

  private failCallsOn(ws: WebSocket): void {
    for (const [id, call] of this.pending) {
      if (call.ws !== ws) continue;
      this.pending.delete(id);
      clearTimeout(call.timer);
      call.resolve(errorResult("The tab closed before the call finished. It may or may not have taken effect; read the data again before retrying."));
    }
  }

  private storeTools(tools: unknown): void {
    const clean = sanitizeTools(tools);
    const json = JSON.stringify(clean);
    if (json !== this.getMeta("tools")) this.setMeta("tools", json);
  }

  private displayName(app: string): string {
    return this.getMeta("title") ?? app;
  }

  private send(ws: WebSocket, message: RelayMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // socket already gone; webSocketClose cleans up
    }
  }

  private getMeta(key: string): string | undefined {
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }
}

function clampTimeout(tool: ToolSpec): number {
  // A confirmation waits on a person, so it gets the longest allowed time.
  const requested = tool.confirm ? MAX_CALL_TIMEOUT_MS : (tool.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS);
  return Math.min(Math.max(requested, 1_000), MAX_CALL_TIMEOUT_MS);
}

export function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Keeps only well-formed tools; the page is enrolled but its data is still input. */
export function sanitizeTools(tools: unknown): ToolSpec[] {
  if (!Array.isArray(tools)) return [];
  const seen = new Set<string>();
  const out: ToolSpec[] = [];
  for (const t of tools.slice(0, MAX_TOOLS)) {
    if (!isRecord(t) || typeof t.name !== "string" || !TOOL_NAME.test(t.name) || seen.has(t.name)) continue;
    if (typeof t.description !== "string" || !isRecord(t.inputSchema) || t.inputSchema.type !== "object") continue;
    seen.add(t.name);
    const spec: ToolSpec = { name: t.name, description: t.description, inputSchema: t.inputSchema as JsonObject };
    if (typeof t.title === "string") spec.title = t.title;
    if (isRecord(t.outputSchema)) spec.outputSchema = t.outputSchema as JsonObject;
    if (isRecord(t.annotations)) spec.annotations = t.annotations;
    if (t.confirm === true) spec.confirm = true;
    if (typeof t.timeoutMs === "number" && Number.isFinite(t.timeoutMs)) spec.timeoutMs = t.timeoutMs;
    out.push(spec);
  }
  return out;
}

function sanitizeResult(result: unknown): CallToolResult {
  if (!isRecord(result) || !Array.isArray(result.content)) {
    return errorResult("The page returned a malformed result.");
  }
  const out: CallToolResult = { content: result.content.filter(isRecord) as CallToolResult["content"] };
  if (isRecord(result.structuredContent)) out.structuredContent = result.structuredContent as JsonObject;
  if (result.isError === true) out.isError = true;
  return out;
}
