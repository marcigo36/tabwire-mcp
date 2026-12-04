import { DurableObject } from "cloudflare:workers";
import {
  CALL_ACK_TIMEOUT_MS,
  CloseCode,
  DEFAULT_CALL_TIMEOUT_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MAX_CALL_TIMEOUT_MS,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  TOOL_NAME_PATTERN,
  isRecord,
  type CallMessage,
  type CallToolResult,
  type CallingClient,
  type JsonObject,
  type PageMessage,
  type RelayMessage,
  type ToolSpec,
  type WelcomeRejection,
} from "@tabwire/page/protocol";
import { randomToken } from "./crypto";
import { RELAY_VERSION, enrollmentHash, passphraseStamp, type Env } from "./env";

/**
 * How long a call waits for a tab to (re)connect before answering "not open".
 * Long, because iPad Safari pauses a page that's off screen: the user has to
 * switch back to it. Claude allows a call 300 s; other clients are similar.
 */
export const DEFAULT_TAB_WAIT_SECONDS = 90;
/** Sockets that never send a valid hello are closed after this long. */
const HELLO_DEADLINE_MS = 10_000;
/** Per-app rate limit on tool calls. */
const RATE_LIMIT = { calls: 60, windowMs: 60_000 };
const MAX_TOOLS = 200;

interface Attachment {
  origin: string;
  ready: boolean;
  connectedAt: number;
  tokenHash?: string;
  tabId?: string;
  /** Another tab took the connection over: this socket finishes its calls, then closes. */
  leaving?: boolean;
}

/** A call sent to one socket: "unresponsive" means it was never acknowledged. */
type Dispatch = CallToolResult | "unresponsive";

interface PendingCall {
  ws: WebSocket;
  acked: boolean;
  resolve: (outcome: Dispatch) => void;
  /** Ack deadline until acknowledged, then the call's own timeout. */
  timer: ReturnType<typeof setTimeout>;
  onTimeout: () => void;
  timeoutMs: number;
}

/**
 * One per app (named by app id). The app's connection belongs to one tab at a
 * time (the "holder"): calls go only there. A tab reconnecting on its own gets
 * the connection back only if it holds it or no tab is connected; taking it
 * over is a deliberate act, and the previous tab then stays disconnected.
 * The hub remembers the app's tools while every tab is closed. Tool arguments
 * and results pass through memory only; nothing about them is stored.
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
      CREATE TABLE IF NOT EXISTS browsers (token_hash TEXT PRIMARY KEY, origin TEXT NOT NULL);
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
    if (connector && connector !== this.getMeta("connector")) this.setMeta("connector", connector);

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const attachment: Attachment = { origin, ready: false, connectedAt: Date.now() };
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

    const attachment = attachmentOf(ws);
    if (message.type === "hello") return this.onHello(ws, attachment, message);
    if (!attachment.ready) return ws.close(CloseCode.Unauthorized, "Say hello first");

    switch (message.type) {
      case "tools":
        if (!attachment.leaving) this.storeTools(message.tools);
        return;
      case "ack": {
        const call = this.pending.get(message.id);
        if (call && call.ws === ws && !call.acked) {
          call.acked = true;
          clearTimeout(call.timer);
          call.timer = setTimeout(call.onTimeout, call.timeoutMs);
        }
        return;
      }
      case "result": {
        const call = this.pending.get(message.id);
        if (call && call.ws === ws) {
          this.pending.delete(message.id);
          clearTimeout(call.timer);
          call.resolve(sanitizeResult(message.result));
          this.closeIfLeft(ws);
        }
        return;
      }
      case "forget":
        if (attachment.tokenHash) this.sql.exec("DELETE FROM browsers WHERE token_hash = ?", attachment.tokenHash);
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
      const a = attachmentOf(ws);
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
    const reject = (reason: WelcomeRejection) => {
      this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, ok: false, reason, connector });
      ws.close(reason === "in-use" ? CloseCode.InUse : CloseCode.Unauthorized, reason);
    };

    if (hello.protocol !== PROTOCOL_VERSION) return reject("unsupported-protocol");
    if (typeof hello.token !== "string" || !Array.isArray(hello.tools) || typeof hello.takeOver !== "boolean") return reject("bad-hello");
    if (typeof hello.tabId !== "string" || !hello.tabId || hello.tabId.length > 100) return reject("bad-hello");
    const tabId = hello.tabId;

    if (!this.env.OWNER_PASSPHRASE) return reject("bad-token");
    await this.forgetBrowsersOnNewPassphrase();
    const tokenHash = await enrollmentHash(this.env, hello.token);
    const browser = this.sql.exec<{ origin: string }>("SELECT origin FROM browsers WHERE token_hash = ?", tokenHash).toArray()[0];
    // The Origin header is set by the browser, so a token copied to another site is useless.
    if (!browser || browser.origin !== attachment.origin) return reject("bad-token");

    // One tab at a time. Reconnecting on its own, a tab gets the connection only if it
    // holds it or nobody is connected; taking over is always deliberate.
    const others = this.readySockets().filter((other) => other !== ws);
    const holder = this.getMeta("holder");
    const heldElsewhere = holder !== tabId && others.some((other) => attachmentOf(other).tabId === holder);
    if (heldElsewhere && !hello.takeOver) return reject("in-use");

    if (holder !== tabId) this.setMeta("holder", tabId);
    if (typeof hello.title === "string" && hello.title) this.setMeta("title", hello.title.slice(0, 200));
    this.storeTools(hello.tools);
    for (const other of others) {
      // This tab's own older socket is dead even if it still looks open; another tab's finishes its calls first.
      if (attachmentOf(other).tabId === tabId) this.retireSocket(other, CloseCode.Replaced, "Replaced by this tab's newer connection");
      else this.letGo(other);
    }
    ws.serializeAttachment({ ...attachment, ready: true, tokenHash, tabId } satisfies Attachment);
    this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, ok: true, connector });
    for (const wake of this.tabWaiters) wake();
  }

  // ── RPC from the Worker ────────────────────────────────────────────────────

  /** The app's title and its tools as last reported, for the MCP server. */
  describe(): { title: string | undefined; tools: ToolSpec[] } {
    return { title: this.getMeta("title"), tools: this.tools() };
  }

  async callTool(name: string, args: JsonObject, client: CallingClient, app: string): Promise<CallToolResult> {
    const now = Date.now();
    this.recentCalls = this.recentCalls.filter((t) => now - t < RATE_LIMIT.windowMs);
    if (this.recentCalls.length >= RATE_LIMIT.calls) {
      return errorResult(`Too many calls to ${this.displayName(app)}: at most ${RATE_LIMIT.calls} a minute. Wait a minute before trying again.`);
    }
    this.recentCalls.push(now);

    const tool = this.tools().find((t) => t.name === name);
    if (!tool) return errorResult(`Unknown tool "${name}". The page no longer offers it; list the tools again.`);

    const timeoutMs = clampTimeout(tool);
    const waitSeconds = tabWaitSeconds(this.env);
    const title = this.displayName(app);
    const notOpen = errorResult(
      `${title} isn't open, or the browser paused it (phones and tablets pause a page that's off screen). ` +
        `Waited ${waitSeconds} s for it. Ask the user to open ${title} in their browser, or switch back to it, then call again. ` +
        `If it's open in more than one tab, the user picks the tab to use with its Connect button.`,
    );
    // Wait for the connected tab: a socket that doesn't acknowledge is dropped and the tab's reconnect awaited.
    // If the wait is used up but the tab reconnected meanwhile, its fresh socket is still tried.
    const deadline = Date.now() + waitSeconds * 1000;
    for (let attempt = 0; attempt < 4; attempt++) {
      const ws = this.connectedTab() ?? (await this.waitForTab(Math.max(0, deadline - Date.now())));
      if (!ws) return notOpen;
      const outcome = await this.dispatch(ws, { type: "call", id: crypto.randomUUID(), name, arguments: args, client, timeoutMs }, app);
      if (outcome !== "unresponsive") return outcome;
      this.retireSocket(ws, CloseCode.Unresponsive, "Didn't acknowledge a call");
    }
    return notOpen;
  }

  private dispatch(ws: WebSocket, call: CallMessage, app: string): Promise<Dispatch> {
    return new Promise<Dispatch>((resolve) => {
      const entry: PendingCall = {
        ws,
        acked: false,
        resolve,
        timeoutMs: call.timeoutMs,
        onTimeout: () => {
          this.pending.delete(call.id);
          this.send(ws, { type: "cancel", id: call.id });
          resolve(errorResult(`${this.displayName(app)} didn't answer within ${Math.round(call.timeoutMs / 1000)} s.`));
          this.closeIfLeft(ws);
        },
        timer: setTimeout(() => {
          if (entry.acked) return;
          this.pending.delete(call.id);
          resolve("unresponsive");
        }, CALL_ACK_TIMEOUT_MS),
      };
      this.pending.set(call.id, entry);
      this.send(ws, call);
    });
  }

  async enroll(origin: string): Promise<string> {
    await this.forgetBrowsersOnNewPassphrase();
    const token = randomToken();
    this.sql.exec("INSERT INTO browsers (token_hash, origin) VALUES (?, ?)", await enrollmentHash(this.env, token), origin);
    return token;
  }

  async enrolledOrigins(): Promise<string[]> {
    await this.forgetBrowsersOnNewPassphrase();
    return this.sql
      .exec<{ origin: string }>("SELECT DISTINCT origin FROM browsers ORDER BY origin")
      .toArray()
      .map((r) => r.origin);
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** The socket of the tab holding the connection, if it's connected. */
  private connectedTab(): WebSocket | undefined {
    const holder = this.getMeta("holder");
    return this.readySockets().find((ws) => {
      const a = attachmentOf(ws);
      return a.tabId === holder && !a.leaving;
    });
  }

  /** Sockets past hello. A socket the page just closed can linger in getWebSockets until webSocketClose runs. */
  private readySockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN && attachmentOf(ws).ready);
  }

  /** Another tab took over: no new calls go here, and the socket closes once its calls are done. */
  private letGo(ws: WebSocket): void {
    ws.serializeAttachment({ ...attachmentOf(ws), leaving: true } satisfies Attachment);
    this.closeIfLeft(ws);
  }

  private closeIfLeft(ws: WebSocket): void {
    if (!attachmentOf(ws).leaving) return;
    for (const call of this.pending.values()) if (call.ws === ws) return;
    try {
      ws.close(CloseCode.Replaced, "Another tab took over");
    } catch {
      // already closed
    }
  }

  /**
   * Enrollments are keyed by the passphrase, so after it changes none can match
   * again. Clearing them keeps the consent page from listing pages that can no
   * longer connect.
   */
  private async forgetBrowsersOnNewPassphrase(): Promise<void> {
    if (!this.env.OWNER_PASSPHRASE) return;
    const stamp = await passphraseStamp(this.env);
    if (this.getMeta("stamp") === stamp) return;
    this.sql.exec("DELETE FROM browsers");
    this.setMeta("stamp", stamp);
  }

  private waitForTab(ms: number): Promise<WebSocket | undefined> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.tabWaiters.delete(done);
        resolve(this.connectedTab());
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
      call.resolve(
        call.acked
          ? errorResult("The tab closed before the call finished. It may or may not have taken effect; read the data again before retrying.")
          : "unresponsive",
      );
    }
  }

  /** Closes a socket we no longer trust; it stops being picked at once (readyState leaves OPEN). */
  private retireSocket(ws: WebSocket, code: number, reason: string): void {
    this.failCallsOn(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
  }

  private tools(): ToolSpec[] {
    const raw = this.getMeta("tools");
    return raw ? (JSON.parse(raw) as ToolSpec[]) : [];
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

function attachmentOf(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

export function tabWaitSeconds(env: Env): number {
  const raw = env.TAB_WAIT_SECONDS?.trim();
  const configured = raw ? Number(raw) : NaN;
  return Number.isFinite(configured) && configured >= 0 ? Math.min(configured, 240) : DEFAULT_TAB_WAIT_SECONDS;
}

function clampTimeout(tool: ToolSpec): number {
  const requested = tool.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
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
    if (!isRecord(t) || typeof t.name !== "string" || !TOOL_NAME_PATTERN.test(t.name) || seen.has(t.name)) continue;
    if (typeof t.description !== "string" || !isRecord(t.inputSchema) || t.inputSchema.type !== "object") continue;
    seen.add(t.name);
    const spec: ToolSpec = { name: t.name, description: t.description, inputSchema: t.inputSchema as JsonObject };
    if (typeof t.title === "string") spec.title = t.title;
    if (isRecord(t.outputSchema)) spec.outputSchema = t.outputSchema as JsonObject;
    if (isRecord(t.annotations)) spec.annotations = t.annotations;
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
