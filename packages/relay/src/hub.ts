import { DurableObject } from "cloudflare:workers";
import { isSpecType } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import {
  CALL_ACK_TIMEOUT_MS,
  CloseCode,
  DEFAULT_CALL_TIMEOUT_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MAX_CALL_TIMEOUT_MS,
  MAX_MESSAGE_BYTES,
  MAX_PROMPTS,
  MAX_RESOURCES,
  MAX_RESOURCE_TEMPLATES,
  MAX_INSTRUCTIONS_CHARS,
  MAX_TOOLS,
  PROTOCOL_VERSION,
  RUN_WINDOW_MS,
  TOOL_NAME_PATTERN,
  isContentBlock,
  isRecord,
  type CallMessage,
  type CallMethod,
  type CallToolResult,
  type Catalog,
  type CallingClient,
  type JsonObject,
  type JsonValue,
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
/**
 * Once `run` went out, the relay answers no sooner than this after it: a page
 * accepts `run` only within RUN_WINDOW_MS of its ack, so by then no late start
 * can follow the answer.
 */
const RUN_SETTLE_MS = RUN_WINDOW_MS + 1_000;
/** A call's whole life on the relay: under Claude's 300 s request limit, so the AI always gets an answer. */
const MAX_CALL_MS = 280_000;
/** A stored catalog's limit, in UTF-8 bytes: well under the 2 MB a Durable Object stores in one value. */
const MAX_CATALOG_BYTES = 1_000_000;
/** How long a cancel that arrived before its call is remembered. */
const EARLY_CANCEL_MS = 10_000;
/** Sockets that never send a valid hello are closed after this long. */
const HELLO_DEADLINE_MS = 10_000;
/** Per-app rate limit on tool calls. */
const RATE_LIMIT = { calls: 60, windowMs: 60_000 };

interface Attachment {
  origin: string;
  /** The app's MCP address as the Worker saw it, for the welcome. */
  connector: string;
  ready: boolean;
  connectedAt: number;
  tokenHash?: string;
  tabId?: string;
  /** Another tab took the connection over: this socket finishes its calls, then closes. */
  leaving?: boolean;
}

/**
 * How one offer of a call to one socket ended:
 * - the page's answer (a result, or for reads an error);
 * - "unresponsive": no ack in time (a frozen or dead socket);
 * - "closed": the socket closed before `run` went out;
 * - "lost": the socket closed after `run` went out, so the call may be running;
 * - a failure: the call can't start (cancelled, out of time, or the tool changed);
 * - "refused": the page will never run this id (its `run` came too late, or never came);
 * - "forgotten": `run` went out earlier, but the tab no longer knows the id (it reloaded);
 * - "timeout": `run` went out and no result came within the tool's timeout;
 * - "cancelled": the AI client went away.
 */
type Delivery = Answer | Failure | "unresponsive" | "closed" | "lost" | "refused" | "forgotten" | "timeout" | "cancelled";

/** The page's answer to a call. A tool call's `result` is a `CallToolResult`. */
export interface Answer {
  result?: JsonObject;
  error?: { code: number; message: string };
}

/** Why a call has no answer from the page, in words for the AI. */
interface Failure {
  failure: string;
}

/** An offer waiting on one socket. */
interface PendingCall {
  ws: WebSocket;
  onAck: (state: unknown) => void;
  onResult: (answer: Answer) => void;
  onClose: () => void;
  /** The socket was let go (another tab took over): give back an offer that hasn't started. */
  release: () => void;
}

/** How the Worker names a call for cancelling: by its own request, and by sign-in plus JSON-RPC id. */
export interface CallKeys {
  request: string;
  shared: string;
}

/** When `run` went out for the call's current id, and to which tab. From then on it may have taken effect. */
interface RunSent {
  tabId: string | undefined;
  at: number;
  timeoutAt: number;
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
  /**
   * Calls in progress by the Worker's key (client and JSON-RPC id), so the AI client can cancel
   * them. Two conversations of one client may reuse an id; a cancel then stops both, which is
   * safe: neither runs twice, and each is told what may have happened.
   */
  private readonly cancels = new Map<string, Set<AbortController>>();
  /** Cancels that arrived before their call, by key, until when they count. */
  private readonly earlyCancels = new Map<string, number>();
  /** Calls that finished recently, by key: a cancel for one of them is late, not early. */
  private readonly finishedKeys = new Map<string, number>();
  private readonly tabWaiters = new Set<() => void>();
  private recentCalls: number[] = [];

  /** The tables exist. They're made on first authenticated use, so a stranger probing app names stores nothing. */
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG));
  }

  /** Whether this app has stored anything yet; reads only. */
  private hasSchema(): boolean {
    if (!this.schemaReady) {
      this.schemaReady = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'browsers'").toArray().length > 0;
    }
    return this.schemaReady;
  }

  private ensureSchema(): void {
    if (this.hasSchema()) return;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browsers (token_hash TEXT PRIMARY KEY, origin TEXT NOT NULL);
    `);
    this.schemaReady = true;
  }

  // ── Page sockets ───────────────────────────────────────────────────────────

  /** WebSocket upgrade, forwarded by the Worker with the app's connector address. */
  async fetch(request: Request): Promise<Response> {
    const origin = request.headers.get("Origin");
    if (request.headers.get("Upgrade") !== "websocket" || !origin) {
      return new Response("Expected a browser WebSocket upgrade", { status: 426 });
    }
    // Nothing is stored before a valid hello. Sockets that never send one are closed
    // by the next connection's sweep, so a stranger can't pile them up.
    this.closeSilentSockets();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const connector = request.headers.get("X-Tabwire-Connector") ?? "";
    const attachment: Attachment = { origin, connector, ready: false, connectedAt: Date.now() };
    server.serializeAttachment(attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string") return ws.close(CloseCode.ProtocolError, "Text frames only");
    // `length` counts UTF-16 units, and a unit is 1–3 bytes in UTF-8: count the bytes only when it matters.
    const tooLarge = raw.length > MAX_MESSAGE_BYTES || (raw.length > MAX_MESSAGE_BYTES / 3 && new TextEncoder().encode(raw).length > MAX_MESSAGE_BYTES);
    if (tooLarge) return ws.close(CloseCode.TooLarge, "Message too large");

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
      case "catalog":
        if (!attachment.leaving && !this.storeCatalog(message.catalog)) ws.close(CloseCode.TooLarge, "Catalog too large");
        return;
      case "ack": {
        const call = this.pending.get(message.id);
        if (call && call.ws === ws) call.onAck(message.state);
        return;
      }
      case "result": {
        const call = this.pending.get(message.id);
        if (call && call.ws === ws) call.onResult(sanitizeAnswer(message));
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

  /** Alarms set by earlier versions still fire: sweep, and set no new one. */
  async alarm(): Promise<void> {
    this.closeSilentSockets();
  }

  /** Closes sockets that connected but never completed a valid hello. */
  private closeSilentSockets(): void {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachmentOf(ws);
      if (!a.ready && now - a.connectedAt >= HELLO_DEADLINE_MS) ws.close(CloseCode.Unauthorized, "No hello");
    }
  }

  private async onHello(ws: WebSocket, attachment: Attachment, hello: Extract<PageMessage, { type: "hello" }>) {
    const connector = attachment.connector;
    const reject = (reason: WelcomeRejection) => {
      this.send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, relayVersion: RELAY_VERSION, ok: false, reason, connector });
      ws.close(reason === "in-use" ? CloseCode.InUse : CloseCode.Unauthorized, reason);
    };

    if (hello.protocol !== PROTOCOL_VERSION) return reject("unsupported-protocol");
    if (typeof hello.token !== "string" || !isRecord(hello.catalog) || typeof hello.takeOver !== "boolean") return reject("bad-hello");
    if (typeof hello.tabId !== "string" || !hello.tabId || hello.tabId.length > 100) return reject("bad-hello");
    const tabId = hello.tabId;

    // Missing until the secret is set again: the page's token is fine, so it keeps it and retries.
    if (!this.env.OWNER_PASSPHRASE) return ws.close(CloseCode.NotConfigured, "The relay has no owner passphrase set");
    // An app nobody enrolled has no tables, and gets none from a stranger's hello.
    if (!this.hasSchema()) return reject("bad-token");
    await this.forgetBrowsersOnNewPassphrase();
    const tokenHash = await enrollmentHash(this.env, hello.token);
    const browser = this.sql.exec<{ origin: string }>("SELECT origin FROM browsers WHERE token_hash = ?", tokenHash).toArray()[0];
    // A browser sets Origin itself, so another web page can't use a copied token. A program outside
    // a browser can send any Origin: there, only the token's secrecy protects the app.
    if (!browser || browser.origin !== attachment.origin) return reject("bad-token");
    // The socket may have closed during the awaits above; it mustn't take the connection then.
    if (ws.readyState !== WebSocket.OPEN) return;

    // One tab at a time. Reconnecting on its own, a tab gets the connection only if it
    // holds it or nobody is connected; taking over is always deliberate.
    const others = this.readySockets().filter((other) => other !== ws);
    const holder = this.getMeta("holder");
    const heldElsewhere = holder !== tabId && others.some((other) => attachmentOf(other).tabId === holder);
    if (heldElsewhere && !hello.takeOver) return reject("in-use");

    // Checked first: a catalog that can't be stored must not cost the other tab its connection.
    if (!this.storeCatalog(hello.catalog)) return reject("too-large");
    if (holder !== tabId) this.setMeta("holder", tabId);
    if (typeof hello.title === "string" && hello.title) this.setMeta("title", hello.title.slice(0, 200));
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

  /** The app's title and its catalog as last reported, for the MCP server. */
  async describe(): Promise<{ title: string | undefined; catalog: Catalog }> {
    // Every MCP request passes here: a passphrase changed since drops the pages enrolled under the old one.
    await this.forgetBrowsersOnNewPassphrase();
    return { title: this.getMeta("title"), catalog: this.catalog() };
  }

  /**
   * Runs one tool call in the tab holding the connection, at most once.
   * `key` is the Worker's handle for {@link cancelCall}.
   *
   * Each id is offered to the tab, which acknowledges it; only then does the relay
   * send `run`, at most once per id and only while the call is still wanted. The
   * page runs it only if `run` comes promptly (RUN_WINDOW_MS). After a socket
   * drops, the same id is offered again, and the page's answer says what happened.
   * A page that will never run an id says "refused", and the relay may start over
   * with a new id. The AI hears "may or may not have taken effect" only when the
   * tab that may have run the call can't tell any more (it reloaded or never came back).
   */
  /**
   * `schema` is the tool's input schema as the Worker checked the arguments
   * against it: if the page's tool changed while the call waited, it doesn't run.
   */
  async callTool(keys: CallKeys, name: string, args: JsonObject, client: CallingClient, app: string, schema: string): Promise<CallToolResult> {
    const limited = this.rateLimited(app);
    if (limited) return errorResult(limited);
    const tool = this.catalog().tools.find((t) => t.name === name);
    if (!tool) return errorResult(`Unknown tool "${name}". The page no longer offers it; list the tools again.`);
    const stillValid = () => {
      const current = this.catalog().tools.find((t) => t.name === name);
      if (!current) return `The tool "${name}" is no longer offered. Nothing ran; list the tools again.`;
      if (JSON.stringify(current.inputSchema) !== schema) {
        return `The tool "${name}" changed while the call waited for the page. Nothing ran; list the tools again and call it with its current arguments.`;
      }
      return undefined;
    };
    const outcome = await this.cancellable(keys, (signal) =>
      this.deliver("tools/call", { name, arguments: args }, client, app, clampTimeout(tool), signal, stillValid),
    );
    if ("failure" in outcome) return errorResult(outcome.failure);
    return sanitizeResult(outcome.result);
  }

  /**
   * Forwards a read (resources/read, prompts/get) to the tab, the same way as a
   * tool call. Answers with the MCP result, or an error for the AI client.
   */
  async request(keys: CallKeys, method: Exclude<CallMethod, "tools/call">, params: JsonObject, client: CallingClient, app: string): Promise<Answer> {
    const limited = this.rateLimited(app);
    if (limited) return { error: { code: INTERNAL_ERROR, message: limited } };
    const timeoutMs = clampTimeout({ timeoutMs: this.catalog().readTimeoutMs });
    const outcome = await this.cancellable(keys, (signal) => this.deliver(method, params, client, app, timeoutMs, signal));
    if ("failure" in outcome) return { error: { code: INTERNAL_ERROR, message: outcome.failure } };
    if (outcome.error) return { error: outcome.error };
    // The read ran: a result AI clients would reject must say so.
    const result = outcome.result ?? {};
    const shaped = method === "resources/read" ? Array.isArray(result.contents) : Array.isArray(result.messages);
    if (!shaped) return { error: { code: INTERNAL_ERROR, message: `The page returned a malformed ${method} result.` } };
    return { result };
  }

  /** The rate limit's refusal, or undefined when this call may go ahead. */
  private rateLimited(app: string): string | undefined {
    const now = Date.now();
    this.recentCalls = this.recentCalls.filter((t) => now - t < RATE_LIMIT.windowMs);
    if (this.recentCalls.length >= RATE_LIMIT.calls) {
      return `Too many calls to ${this.displayName(app)}: at most ${RATE_LIMIT.calls} a minute. Wait a minute before trying again.`;
    }
    this.recentCalls.push(now);
    return undefined;
  }

  /**
   * Runs `work` with a signal that {@link cancelCall} aborts by either key: the request's own
   * (its client disconnecting cancels exactly this call) or the shared one (sign-in and JSON-RPC
   * id, which a 2025-era `notifications/cancelled` names; two conversations may share it).
   */
  private async cancellable<T>(keys: CallKeys, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cancel = new AbortController();
    // The cancel can arrive first: it comes on a request of its own.
    const early = this.earlyCancels.get(keys.shared);
    if (early !== undefined && early > Date.now()) {
      this.earlyCancels.delete(keys.shared);
      cancel.abort();
    }
    for (const key of [keys.request, keys.shared]) {
      const sameKey = this.cancels.get(key) ?? new Set();
      sameKey.add(cancel);
      this.cancels.set(key, sameKey);
    }
    try {
      return await work(cancel.signal);
    } finally {
      for (const key of [keys.request, keys.shared]) {
        const sameKey = this.cancels.get(key);
        sameKey?.delete(cancel);
        if (!sameKey?.size) this.cancels.delete(key);
      }
      // A cancel arriving after this must not be kept for a later call that reuses the id.
      this.remember(this.finishedKeys, keys.shared, 50);
    }
  }

  /** Keeps `key` for EARLY_CANCEL_MS, at most `perGrant` per sign-in (a key starts with its grant), dropping the oldest. */
  private remember(map: Map<string, number>, key: string, perGrant: number): void {
    const now = Date.now();
    for (const [k, until] of map) if (until <= now) map.delete(k);
    const grant = key.split(" ")[0];
    const same = [...map.keys()].filter((k) => k.split(" ")[0] === grant);
    for (const old of same.slice(0, Math.max(0, same.length - perGrant + 1))) map.delete(old);
    map.set(key, now + EARLY_CANCEL_MS);
  }

  /** The AI client cancelled: a call that hasn't started never will, and a running one is told to stop. */
  cancelCall(key: string): void {
    const running = this.cancels.get(key);
    if (running?.size) {
      for (const cancel of running) cancel.abort();
      return;
    }
    // A request's own key is never reused: nothing to remember.
    if (!key.includes(" ")) return;
    // Already finished: a late cancel, not an early one.
    const finished = this.finishedKeys.get(key);
    if (finished !== undefined && finished > Date.now()) return;
    // Not here yet: remember it briefly, with a share per sign-in so one client can't crowd out the rest.
    this.remember(this.earlyCancels, key, 20);
  }

  private async deliver(
    method: CallMethod,
    params: JsonObject,
    client: CallingClient,
    app: string,
    timeoutMs: number,
    signal: AbortSignal,
    stillValid: () => string | undefined = () => undefined,
  ): Promise<Answer | Failure> {
    const title = this.displayName(app);
    const waitSeconds = tabWaitSeconds(this.env);
    const failure = (text: string): Failure => ({ failure: text });
    const notOpen = failure(
      `${title} isn't open, or the browser paused it (phones and tablets pause a page that's off screen). ` +
        `Waited ${waitSeconds} s for it; the call didn't run. Ask the user to open ${title} in their browser, or switch back to it, then call again. ` +
        `If it's open in more than one tab, the user picks the tab to use with its Connect button.`,
    );
    const unsteady = failure(`${title} is open, but its connection kept dropping, so the call didn't run. Ask the user to reload ${title}, then call again.`);
    const maybeRan = failure(
      `The tab running this call closed or stopped answering before it finished. It may or may not have taken effect; read the data again before retrying.`,
    );
    const timedOut = failure(
      `${title} didn't finish within ${Math.round(timeoutMs / 1000)} s. It may or may not have taken effect; read the data again before retrying.`,
    );
    const cancelled = failure("The call was cancelled before it started. Nothing was changed.");
    const cancelledRunning = failure("The call was cancelled while it ran. It may or may not have taken effect; read the data again before retrying.");
    const tooLate = failure(`${title} came back too late to run the call in time, so it didn't run. Call again.`);

    const stopAt = Date.now() + MAX_CALL_MS;
    let deadline = Math.min(Date.now() + waitSeconds * 1000, stopAt);
    let id = crypto.randomUUID();
    let run: RunSent | undefined;
    // Never answer while a `run` might still be accepted.
    const settle = async (result: Failure) => {
      const wait = run ? run.at + RUN_SETTLE_MS - Date.now() : 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      return result;
    };
    // Checked right before `run` goes out: only a call that can still finish in time, and that's still valid.
    const mayRun = (): Failure | undefined => {
      if (signal.aborted) return cancelled;
      if (Date.now() + timeoutMs + RUN_SETTLE_MS > stopAt) return tooLate;
      const problem = stillValid();
      return problem ? failure(problem) : undefined;
    };

    for (let offers = 0; offers < 10; offers++) {
      if (signal.aborted) return run ? settle(cancelledRunning) : cancelled;
      if (Date.now() >= stopAt) break;
      const ws = this.connectedTab() ?? (await this.waitForTab(deadline - Date.now(), signal));
      if (signal.aborted) return run ? settle(cancelledRunning) : cancelled;
      if (!ws) return run ? settle(maybeRan) : notOpen;
      const tabId = attachmentOf(ws).tabId;
      // Only the tab that got `run` can say what became of it.
      if (run && tabId !== run.tabId) return settle(maybeRan);

      // After `run` went out, an offer only asks what happened: the page never treats it as new.
      const call: CallMessage = { type: "call", id, method, params, client, timeoutMs, ...(run ? { asking: true } : {}) };
      const outcome = await this.offer(
        ws,
        call,
        run,
        signal,
        mayRun,
        () => {
          run = { tabId, at: Date.now(), timeoutAt: Date.now() + timeoutMs };
          return run;
        },
        stopAt,
      );
      if (typeof outcome === "object") return outcome;
      switch (outcome) {
        case "unresponsive":
          this.retireSocket(ws, CloseCode.Unresponsive, "Didn't acknowledge a call");
          // Before `run`, each id is offered to one socket only: another page load sharing this tab's id
          // (a duplicated tab) can then never mistake it for its own.
          if (!run) id = crypto.randomUUID();
          continue;
        case "closed":
          if (!run) id = crypto.randomUUID();
          continue;
        case "lost":
          // It may be running in that tab: give the tab the full wait to come back and say.
          deadline = Math.min(Date.now() + waitSeconds * 1000, stopAt);
          continue;
        case "refused":
          // That id never ran and never will: start over.
          id = crypto.randomUUID();
          run = undefined;
          continue;
        case "forgotten":
          return settle(maybeRan);
        case "timeout":
          return settle(timedOut);
        case "cancelled":
          return run ? settle(cancelledRunning) : cancelled;
      }
    }
    if (run) return settle(maybeRan);
    return Date.now() >= stopAt ? tooLate : unsteady;
  }

  /**
   * Offers `call` to one socket. On "new", and only if `mayRun` allows it, sends
   * `run` and waits for the result until the call's time is up.
   */
  private offer(
    ws: WebSocket,
    call: CallMessage,
    run: RunSent | undefined,
    signal: AbortSignal,
    mayRun: () => Failure | undefined,
    onRun: () => RunSent,
    stopAt: number,
  ): Promise<Delivery> {
    return new Promise<Delivery>((resolve) => {
      /** `run` went out for this id (now or earlier): a closed socket means the call may be running. */
      let running = run !== undefined;
      /** The result timer replaced the ack timer. */
      let waiting = false;
      // No ack wait past the call's overall limit. Cut short by that limit, the wait says nothing about
      // the socket, so it isn't treated as unresponsive (which would close it).
      const ackWait = stopAt - Date.now();
      let timer = setTimeout(() => finish(ackWait < CALL_ACK_TIMEOUT_MS ? "closed" : "unresponsive"), Math.max(0, Math.min(CALL_ACK_TIMEOUT_MS, ackWait)));
      const finish = (outcome: Delivery) => {
        if (this.pending.get(call.id) !== entry) return;
        this.pending.delete(call.id);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
        this.closeIfLeft(ws);
      };
      const waitForResult = (until: number) => {
        running = true;
        waiting = true;
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.send(ws, { type: "cancel", id: call.id });
          finish("timeout");
        }, Math.max(0, until - Date.now()));
      };
      const onAbort = () => {
        this.send(ws, { type: "cancel", id: call.id });
        finish("cancelled");
      };
      const entry: PendingCall = {
        ws,
        onAck: (state) => {
          if (state === "refused") return finish("refused");
          // The page doesn't know a call that `run` went out for: it reloaded since. It may have run.
          if (run && (state === "unknown" || state === "new")) return finish("forgotten");
          if (state === "running") {
            // Started on an earlier socket: wait for its result until the call's time is up.
            if (!waiting) waitForResult(run?.timeoutAt ?? Date.now() + call.timeoutMs);
            return;
          }
          if (state !== "new" || running) return;
          const refusal = mayRun();
          if (refusal) {
            this.send(ws, { type: "cancel", id: call.id });
            return finish(refusal);
          }
          const sent = onRun();
          this.send(ws, { type: "run", id: call.id });
          waitForResult(sent.timeoutAt);
        },
        onResult: (answer) => finish(answer),
        onClose: () => finish(running ? "lost" : "closed"),
        release: () => {
          // Another tab took over before this call started here: it goes to that tab instead.
          if (running) return;
          this.send(ws, { type: "cancel", id: call.id });
          finish("closed");
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(call.id, entry);
      this.send(ws, call);
    });
  }

  async enroll(origin: string): Promise<string> {
    this.ensureSchema();
    await this.forgetBrowsersOnNewPassphrase();
    const token = randomToken();
    this.sql.exec("INSERT INTO browsers (token_hash, origin) VALUES (?, ?)", await enrollmentHash(this.env, token), origin);
    return token;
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
    for (const call of [...this.pending.values()]) if (call.ws === ws) call.release();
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
   * again. Clearing them keeps the table from filling with dead rows.
   */
  private async forgetBrowsersOnNewPassphrase(): Promise<void> {
    if (!this.env.OWNER_PASSPHRASE || !this.hasSchema()) return;
    const stamp = await passphraseStamp(this.env);
    if (this.getMeta("stamp") === stamp) return;
    this.sql.exec("DELETE FROM browsers");
    this.setMeta("stamp", stamp);
    // Sockets connected under the old passphrase go too. Their pages reconnect, and their tokens are refused.
    for (const socket of this.readySockets()) this.retireSocket(socket, CloseCode.PassphraseChanged, "The passphrase changed");
  }

  /** Resolves when a tab holds the connection, after `ms`, or when `signal` aborts. */
  private waitForTab(ms: number, signal: AbortSignal): Promise<WebSocket | undefined> {
    if (ms <= 0 || signal.aborted) return Promise.resolve(this.connectedTab());
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.tabWaiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve(this.connectedTab());
      };
      const timer = setTimeout(done, ms);
      this.tabWaiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private failCallsOn(ws: WebSocket): void {
    for (const call of [...this.pending.values()]) if (call.ws === ws) call.onClose();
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

  private catalog(): Catalog {
    const raw = this.getMeta("catalog");
    return raw ? (JSON.parse(raw) as Catalog) : sanitizeCatalog(undefined);
  }

  /** Stores the page's catalog; false when it's too large to keep. */
  private storeCatalog(catalog: unknown): boolean {
    const json = JSON.stringify(sanitizeCatalog(catalog));
    if (json.length > MAX_CATALOG_BYTES || new TextEncoder().encode(json).length > MAX_CATALOG_BYTES) return false;
    if (json !== this.getMeta("catalog")) this.setMeta("catalog", json);
    return true;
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
    if (!this.hasSchema()) return undefined;
    return this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }

  private setMeta(key: string, value: string): void {
    this.ensureSchema();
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

function clampTimeout(tool: { timeoutMs?: number | undefined }): number {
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
    // Tasks aren't carried, so a tool that requires them can't be called through the relay.
    if (isRecord(t.execution) && t.execution.taskSupport === "required") continue;
    if (typeof t.title === "string") spec.title = t.title;
    // An output schema AI clients couldn't compile is left out, rather than the tool.
    if (isRecord(t.outputSchema) && schemaCheckable(t.outputSchema as JsonObject)) spec.outputSchema = t.outputSchema as JsonObject;
    if (isRecord(t.annotations)) spec.annotations = t.annotations;
    if (typeof t.timeoutMs === "number" && Number.isFinite(t.timeoutMs)) spec.timeoutMs = t.timeoutMs;
    if (isRecord(t._meta)) spec._meta = t._meta as JsonObject;
    if (Array.isArray(t.icons)) spec.icons = t.icons as JsonValue[];
    if (isRecord(t.execution)) spec.execution = t.execution as JsonObject;
    // AI clients check the whole tools/list against MCP's schema: one malformed tool would hide them all.
    // And a schema the relay can't check would list a tool every call to which fails.
    if (!isSpecType.Tool(toMcpShape(spec)) || !schemaCheckable(spec.inputSchema)) continue;
    out.push(spec);
  }
  return out;
}

function sanitizeResult(result: unknown): CallToolResult {
  // The tool has run by now: a result the AI client would reject must say so, not look like bad arguments.
  if (!isRecord(result) || !Array.isArray(result.content) || !result.content.every(isContentBlock)) {
    return errorResult("The tool ran, but the page returned a malformed result. It may have taken effect; read the data again before retrying.");
  }
  const out: CallToolResult = { content: result.content as CallToolResult["content"] };
  // Any JSON value, null included: tools whose outputSchema isn't an object return arrays, primitives or null.
  if ("structuredContent" in result && result.structuredContent !== undefined) out.structuredContent = result.structuredContent as JsonValue;
  if (result.isError === true) out.isError = true;
  if (isRecord(result._meta)) out._meta = result._meta as JsonObject;
  return out;
}

/** JSON-RPC's internal error: what a read that failed in the relay answers with. */
const INTERNAL_ERROR = -32603;

/** A result message as the relay trusts it: a result object, or an error with a code and a message. */
function sanitizeAnswer(message: { result?: unknown; error?: unknown }): Answer {
  if (isRecord(message.error)) {
    const code = typeof message.error.code === "number" && Number.isInteger(message.error.code) ? message.error.code : INTERNAL_ERROR;
    const text = typeof message.error.message === "string" ? message.error.message.slice(0, 2_000) : "The page couldn't answer.";
    return { error: { code, message: text } };
  }
  return isRecord(message.result) ? { result: message.result as JsonObject } : { error: { code: INTERNAL_ERROR, message: "The page returned a malformed result." } };
}

/** Keeps what's well formed from the page's catalog, within the caps. */
export function sanitizeCatalog(catalog: unknown): Catalog {
  const c = isRecord(catalog) ? catalog : {};
  const named = <T extends JsonObject>(items: unknown, max: number, key: string, field: string): T[] => {
    if (!Array.isArray(items)) return [];
    const seen = new Set<string>();
    const out: T[] = [];
    for (const item of items) {
      if (out.length >= max) break;
      if (!isRecord(item) || typeof item.name !== "string" || typeof item[field] !== "string") continue;
      const id = String(item[key]);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(item as T);
    }
    return out;
  };
  return {
    tools: sanitizeTools(c.tools),
    resources: named<JsonObject>(c.resources, MAX_RESOURCES, "uri", "uri").filter((r) => isSpecType.Resource(r)) as Catalog["resources"],
    resourceTemplates: named<JsonObject>(c.resourceTemplates, MAX_RESOURCE_TEMPLATES, "uriTemplate", "uriTemplate").filter((r) => isSpecType.ResourceTemplate(r)) as Catalog["resourceTemplates"],
    prompts: named<JsonObject>(c.prompts, MAX_PROMPTS, "name", "name").filter((p) => isSpecType.Prompt(p)) as Catalog["prompts"],
    ...(typeof c.readTimeoutMs === "number" && Number.isFinite(c.readTimeoutMs) ? { readTimeoutMs: c.readTimeoutMs } : {}),
    ...(typeof c.instructions === "string" && c.instructions.trim() ? { instructions: c.instructions.slice(0, MAX_INSTRUCTIONS_CHARS) } : {}),
  };
}

/** The tool as MCP lists it (without the page-only `timeoutMs`), for the spec check. */
function toMcpShape(spec: ToolSpec): unknown {
  const { timeoutMs: _timeoutMs, ...tool } = spec;
  return tool;
}

const schemaValidator = new CfWorkerJsonSchemaValidator();

/**
 * Whether a schema can be used (draft-07, 2019-09, 2020-12): compiled and run once, since some
 * problems (an unresolved $ref) only show when validating.
 */
function schemaCheckable(schema: JsonObject): boolean {
  try {
    schemaValidator.getValidator(schema)({});
    return true;
  } catch {
    return false;
  }
}
