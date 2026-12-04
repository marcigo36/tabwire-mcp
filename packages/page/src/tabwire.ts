import { ConnectDialog } from "./dialog";
import {
  CloseCode,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  LOOPBACK_HOSTS,
  PROTOCOL_VERSION,
  TOOL_NAME_PATTERN,
  isRecord,
  isValidAppId,
  type CallMessage,
  type CallingClient,
  type JsonObject,
  type PageMessage,
  type RelayInfo,
  type RelayMessage,
  type ToolSpec,
} from "./protocol";
import { errorResult, failure, toCallToolResult, type ToolReturn } from "./result";
import { defaultStrings, fill, type Strings } from "./strings";
import { LIBRARY_VERSION } from "./version";

export { LIBRARY_VERSION };
export const LIBRARY_NAME = "@tabwire/page";
/** The oldest relay this release works with. Raise it when the page needs a relay change. */
export const MIN_RELAY_VERSION = 1;

const MAX_BACKOFF_MS = 30_000;
/** Coming back to the page, a socket that doesn't answer a ping this fast is replaced. */
const FOREGROUND_PROBE_MS = 3_000;
/** Without a pong for this long the socket is presumed dead (mobile browsers drop them silently). */
const PONG_STALE_MS = 2.5 * HEARTBEAT_INTERVAL_MS;
/** How often a connection checks on itself: a late tick means the browser froze the page. */
const WATCH_INTERVAL_MS = 5_000;
/** A new socket that hasn't opened by then is abandoned. */
const OPEN_TIMEOUT_MS = 10_000;
/**
 * After this many sockets in a row fail to open while the relay answers HTTP,
 * the browser itself is stuck (WebKit bug 308073: after a resume, iOS Safari
 * can leave every new WebSocket in CONNECTING until the page reloads).
 */
const STUCK_AFTER = 2;
/** Automatic reloads are at most this frequent, so a reload can never loop. */
const RELOAD_COOLDOWN_MS = 5 * 60_000;

export type TabwireStatus =
  /** No relay address yet: the connect dialog asks for it. */
  | "needs-relay"
  /** Relay known, but this browser isn't enrolled for this app. */
  | "needs-enrollment"
  /** The enroll popup is open. */
  | "enrolling"
  | "connecting"
  | "connected"
  /** The relay isn't answering; retrying with backoff. */
  | "unreachable"
  /**
   * Another tab (or browser) holds this app's connection, so AI calls go there.
   * This tab stays disconnected until {@link Tabwire.takeOver} is called, for
   * example from the dialog's "Use here" button.
   */
  | "in-use-elsewhere"
  /** The relay is older than this library needs. */
  | "relay-outdated";

export type TabwireNotice = "popup-blocked" | "rejected" | "stuck";

export interface TabwireState {
  status: TabwireStatus;
  /** The relay address, e.g. https://tabwire-relay.you.workers.dev. */
  relay?: string;
  /** This app's MCP address, to add in Claude or any other MCP client. */
  connector?: string;
  /** A one-off note for the dialog to show. */
  notice?: TabwireNotice;
}

export interface ToolContext {
  /** The AI client making the call (Claude, ChatGPT, …). Its name is self-asserted. */
  client: CallingClient;
  /** Aborted when the relay gives up on the call. */
  signal: AbortSignal;
}

/** A call from an AI agent, as {@link TabwireOptions.beforeAgentCall} sees it. */
export interface AgentCall {
  /** The tool's name. */
  tool: string;
  args: JsonObject;
  /** The AI client making the call. Its name is self-asserted. */
  client: CallingClient;
  /** True only for tools marked `annotations: { readOnlyHint: true }`; anything else may write. */
  readOnly: boolean;
  /** Aborted when the relay gives up on the call. */
  signal: AbortSignal;
}

export interface PageTool<Args = any> extends Omit<ToolSpec, "inputSchema"> {
  /** JSON Schema for the arguments; defaults to an object with no properties. */
  inputSchema?: JsonObject;
  execute(args: Args, context: ToolContext): ToolReturn | Promise<ToolReturn>;
}

export interface TabwireOptions {
  /** This app's id: lowercase letters, digits and dashes. Becomes `/s/<app>/mcp`. */
  app: string;
  /**
   * `"user"` (the default) uses the relay address the user pastes in the connect
   * dialog. An app provider that hosts a relay passes its address instead.
   */
  relay?: "user" | string;
  /** Shown to the AI in messages such as "<title> isn't open". Defaults to document.title. */
  title?: string;
  /** Translations for any UI text. */
  strings?: Partial<Strings>;
  /** Where the relay address and this browser's token live. Defaults to localStorage. */
  storage?: Storage;
  /** Connect on construction when this browser is already enrolled. Default true. */
  autoConnect?: boolean;
  /**
   * Reload the page when the browser can no longer open sockets (a WebKit bug
   * after resuming from the background). Only for pages that lose nothing on
   * reload. Otherwise the connect dialog offers a Reload button. Default false.
   */
  reloadWhenStuck?: boolean;
  /**
   * Runs before every call from an AI agent, before the tool itself. Use it to
   * show that an AI is working, close an open editor, or ask the user. Throw to
   * refuse the call: the tool doesn't run and the agent gets the error's message,
   * so say why and what would help. Time spent here counts against the call's
   * timeout (`timeoutMs` on the tool, 20 s by default).
   */
  beforeAgentCall?: (call: AgentCall) => void | Promise<void>;
  /**
   * Log connection events and every call (arguments and results) to the console
   * with a `[tabwire]` prefix. For development only.
   */
  debug?: boolean;
}

/**
 * Exposes an app's tools to AI agents (Claude, ChatGPT, any MCP client) through the user's own relay.
 *
 * ```ts
 * const tw = new Tabwire({ app: "codex-magica" });
 * tw.registerTool({ name: "level_up", description: "…", inputSchema: {…}, execute: ({ id }) => levelUp(id) });
 * connectButton.onclick = () => tw.openConnectDialog();
 * ```
 */
export class Tabwire {
  readonly app: string;
  readonly strings: Strings;

  private readonly options: TabwireOptions;
  private readonly storage: Storage | undefined;
  private readonly tools = new Map<string, PageTool>();
  private readonly listeners = new Set<(state: TabwireState) => void>();
  private readonly inFlight = new Map<string, AbortController>();
  private state: TabwireState;
  private ws: WebSocket | undefined;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private toolsTimer: ReturnType<typeof setTimeout> | undefined;
  private backoffMs = 1_000;
  private stopped = false;
  private dialog: ConnectDialog | undefined;
  private enrollCleanup: (() => void) | undefined;
  private lastPong = 0;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private watch: ReturnType<typeof setInterval> | undefined;
  private stuckOpens = 0;
  private tabId = tabIdentity();
  /** The next hello asks to take the connection over from another tab. */
  private takingOver = false;
  /** Aborted by destroy(): removes every listener this instance added. */
  private readonly lifetime = new AbortController();

  constructor(options: TabwireOptions) {
    if (!isValidAppId(options.app)) throw new Error(`Tabwire: invalid app id "${options.app}"`);
    this.options = options;
    this.app = options.app;
    this.strings = { ...defaultStrings, ...options.strings };
    this.storage = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    this.state = this.initialState();

    if (typeof window !== "undefined") {
      const nudge = () => this.onForeground();
      const signal = this.lifetime.signal;
      window.addEventListener("focus", nudge, { signal });
      window.addEventListener("online", nudge, { signal });
      // Restored from the back/forward cache: its socket was closed meanwhile.
      window.addEventListener("pageshow", (event) => event.persisted && nudge(), { signal });
      document.addEventListener("resume", nudge, { signal }); // Page Lifecycle API (Chromium)
      document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && nudge(), { signal });
    }
    if (options.autoConnect !== false && this.state.status === "connecting") queueMicrotask(() => this.connect());
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  /** Adds a tool, or replaces one with the same name. Returns a function that removes it. */
  registerTool<Args = any>(tool: PageTool<Args>): () => void {
    if (!TOOL_NAME_PATTERN.test(tool.name)) throw new Error(`Tabwire: invalid tool name "${tool.name}"`);
    this.tools.set(tool.name, tool as PageTool);
    this.scheduleToolsUpdate();
    return () => {
      if (this.tools.get(tool.name) === tool) this.unregisterTool(tool.name);
    };
  }

  unregisterTool(name: string): void {
    if (this.tools.delete(name)) this.scheduleToolsUpdate();
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * Runs a tool directly, as the app itself, without the relay. For an
   * app's own tests and debugging.
   */
  async callTool(name: string, args: JsonObject = {}, client: CallingClient = { id: "local", name: "Local" }) {
    const tool = this.tools.get(name);
    if (!tool) return errorResult(`No tool named "${name}"`);
    try {
      return toCallToolResult(await tool.execute(args, { client, signal: new AbortController().signal }), this.strings);
    } catch (error) {
      return failure(error, this.strings);
    }
  }

  /** The tool list as sent to the relay. */
  toolSpecs(): ToolSpec[] {
    return [...this.tools.values()].map(({ execute: _execute, inputSchema, ...rest }) => ({
      ...rest,
      inputSchema: inputSchema ?? { type: "object", properties: {} },
    }));
  }

  // ── State ──────────────────────────────────────────────────────────────────

  getState(): TabwireState {
    return this.state;
  }

  /** Calls `listener` on every state change. Returns an unsubscribe function. */
  subscribe(listener: (state: TabwireState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get relay(): string | undefined {
    if (this.relayIsFixed) return normalizeRelay(this.options.relay!);
    return this.read(RELAY_KEY);
  }

  /** True when the app passed its own relay address, so the user can't change it. */
  get relayIsFixed(): boolean {
    return !!this.options.relay && this.options.relay !== "user";
  }

  // ── Connecting ─────────────────────────────────────────────────────────────

  /** Shows the connect dialog: relay address, enrollment, the connector address, Forget. */
  openConnectDialog(): void {
    this.dialog ??= new ConnectDialog(this);
    this.dialog.open();
  }

  /**
   * Checks and saves the relay address the user pasted. Resolves to an error
   * key for the dialog, or undefined on success.
   */
  async setRelay(input: string): Promise<"invalid" | "unreachable" | "not-a-relay" | undefined> {
    const relay = normalizeRelay(input);
    if (!relay) return "invalid";
    const info = await fetchInfo(relay);
    if (info === "unreachable") return "unreachable";
    if (info === "not-a-relay") return "not-a-relay";
    this.disconnect();
    this.write(RELAY_KEY, relay);
    this.stopped = false;
    this.setState(this.initialState());
    if (this.token) this.takeOver(); // the user is setting up this tab
    return undefined;
  }

  /** Forgets the stored relay address so the dialog asks again. */
  clearRelay(): void {
    if (this.relayIsFixed) return;
    this.disconnect();
    this.remove(RELAY_KEY);
    this.setState({ status: "needs-relay" });
  }

  /**
   * Opens the relay's enroll popup. Call it straight from a click handler, or
   * the browser blocks the window.
   */
  startEnrollment(): void {
    const relay = this.relay;
    if (!relay) return this.setState({ status: "needs-relay" });
    this.enrollCleanup?.();

    const relayOrigin = new URL(relay).origin;
    const popup = window.open(`${relay}/enroll?app=${encodeURIComponent(this.app)}`, "tabwire-enroll", "popup,width=460,height=640");
    if (!popup) return this.setState({ status: "needs-enrollment", relay, notice: "popup-blocked" });
    this.setState({ status: "enrolling", relay });

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== relayOrigin || event.source !== popup || !isRecord(event.data)) return;
      const data = event.data;
      if (data.type === "tabwire:enroll-ready") {
        popup.postMessage({ type: "tabwire:enroll-hello", app: this.app }, relayOrigin);
      } else if (data.type === "tabwire:enrolled" && data.app === this.app && typeof data.token === "string") {
        cleanup();
        this.write(this.tokenKey(relay), data.token);
        this.takeOver(); // the user just connected this tab
      } else if (data.type === "tabwire:enroll-cancelled") {
        cleanup();
        this.setState({ status: "needs-enrollment", relay });
      }
    };
    const poll = setInterval(() => {
      if (!popup.closed) return;
      cleanup();
      if (this.state.status === "enrolling") this.setState({ status: "needs-enrollment", relay });
    }, 500);
    const cleanup = () => {
      clearInterval(poll);
      window.removeEventListener("message", onMessage);
      this.enrollCleanup = undefined;
    };
    window.addEventListener("message", onMessage);
    this.enrollCleanup = cleanup;
  }

  /**
   * Makes this tab the one AI calls go to, disconnecting the tab that had them;
   * that tab stays disconnected until it takes over in turn. The dialog's "Use
   * here" button calls this. An app may also call it when the tab gains focus
   * or the user starts editing, if it wants the connection to follow the user.
   */
  takeOver(): void {
    if (this.state.status === "connected") return;
    this.takingOver = true;
    void this.connect();
  }

  /**
   * Connects if a relay and an enrollment token are known; otherwise updates
   * the status. If another tab holds the connection, this tab doesn't take it:
   * the status becomes "in-use-elsewhere". Use {@link takeOver} for that.
   */
  async connect(): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    this.stopped = false;
    const relay = this.relay;
    if (!relay) return this.setState({ status: "needs-relay" });
    if (!this.token) return this.setState({ status: "needs-enrollment", relay });
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.reconnectTimer);

    this.setState({
      ...this.state,
      status: this.state.status === "unreachable" ? "unreachable" : "connecting",
      relay,
      notice: this.stuckOpens >= STUCK_AFTER ? "stuck" : undefined,
    });
    const info = await fetchInfo(relay);
    if (this.stopped || this.ws) return;
    if (info === "unreachable" || info === "not-a-relay") return this.retryLater("unreachable");
    if (info.relayVersion < MIN_RELAY_VERSION || !info.protocols.includes(PROTOCOL_VERSION)) {
      return this.setState({ status: "relay-outdated", relay });
    }
    this.openSocket(relay);
  }

  /** Closes the connection without forgetting anything. */
  disconnect(): void {
    this.stopped = true;
    this.takingOver = false;
    clearTimeout(this.reconnectTimer);
    this.closeSocket(1000);
  }

  /** Disconnects and removes everything this instance added to the page: listeners, timers, the dialog. */
  destroy(): void {
    this.disconnect();
    this.lifetime.abort();
    this.enrollCleanup?.();
    clearTimeout(this.toolsTimer);
    this.dialog?.destroy();
    this.dialog = undefined;
    this.listeners.clear();
  }

  /** Removes this browser's enrollment on the relay and locally. */
  forgetBrowser(): void {
    const relay = this.relay;
    if (this.ws?.readyState === WebSocket.OPEN) this.send({ type: "forget" });
    this.disconnect();
    if (relay) this.remove(this.tokenKey(relay));
    this.setState(relay ? { status: "needs-enrollment", relay } : { status: "needs-relay" });
  }

  // ── Socket ─────────────────────────────────────────────────────────────────

  private openSocket(relay: string): void {
    const url = new URL(`/v1/page?app=${encodeURIComponent(this.app)}`, relay);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    this.ws = ws;
    this.watchSocket(ws);

    ws.addEventListener("open", () => {
      this.stuckOpens = 0;
      this.send({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        app: this.app,
        token: this.token ?? "",
        tools: this.toolSpecs(),
        title: this.options.title ?? (typeof document === "undefined" ? this.app : document.title || this.app),
        library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
        tabId: this.tabId,
        takeOver: this.takingOver,
      });
      this.lastPong = Date.now();
      this.heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastPong > PONG_STALE_MS) return this.reconnectNow();
        ws.send(HEARTBEAT_PING);
      }, HEARTBEAT_INTERVAL_MS);
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      this.lastPong = Date.now(); // any frame proves the socket is alive
      if (event.data === HEARTBEAT_PONG) return;
      let message: RelayMessage;
      try {
        message = JSON.parse(event.data) as RelayMessage;
      } catch {
        return;
      }
      this.onRelayMessage(message, relay);
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.debug("socket closed", event.code, event.reason);
      this.ws = undefined;
      clearInterval(this.heartbeat);
      clearInterval(this.watch);
      for (const controller of this.inFlight.values()) controller.abort();
      this.inFlight.clear();
      if (this.stopped) return;
      if (event.code === CloseCode.Replaced) return this.lostToAnotherTab(true);
      if (event.code === CloseCode.Unauthorized || event.code === CloseCode.Forgotten) return; // handled via welcome / forget
      this.retryLater(this.state.status === "connected" ? "connecting" : "unreachable");
    });
  }

  /**
   * Checks on a socket every few seconds. A late tick means the browser froze
   * the page (iPad Safari does this off screen, sometimes without a
   * visibilitychange), so the socket is probed as if the page had come back.
   */
  private watchSocket(ws: WebSocket): void {
    clearInterval(this.watch);
    let lastTick = Date.now();
    let openBy = lastTick + OPEN_TIMEOUT_MS;
    this.watch = setInterval(() => {
      if (this.ws !== ws) return clearInterval(this.watch);
      const now = Date.now();
      const resumed = now - lastTick > 3 * WATCH_INTERVAL_MS;
      lastTick = now;
      if (ws.readyState === WebSocket.CONNECTING) {
        if (resumed) openBy = now + OPEN_TIMEOUT_MS; // time spent frozen doesn't count
        else if (now > openBy) this.onStuckOpen(ws);
        return;
      }
      if (resumed) {
        this.debug("the page was frozen; checking the socket");
        this.onForeground();
      }
    }, WATCH_INTERVAL_MS);
  }

  /** A socket never opened although the relay answered over HTTP just before. */
  private onStuckOpen(ws: WebSocket): void {
    this.stuckOpens++;
    this.debug(`socket didn't open in ${OPEN_TIMEOUT_MS / 1000} s (${this.stuckOpens} in a row)`);
    this.ws = undefined;
    clearInterval(this.watch);
    try {
      ws.close();
    } catch {
      // never opened
    }
    if (this.stuckOpens >= STUCK_AFTER && this.options.reloadWhenStuck && claimReload()) return location.reload();
    this.retryLater("connecting");
    if (this.stuckOpens >= STUCK_AFTER) this.setState({ ...this.state, notice: "stuck" });
  }

  private onRelayMessage(message: RelayMessage, relay: string): void {
    switch (message.type) {
      case "welcome":
        if (message.ok) {
          this.backoffMs = 1_000;
          this.takingOver = false;
          this.setState({ status: "connected", relay, connector: message.connector });
        } else if (message.reason === "in-use") {
          // takeOver() was called after this socket's hello went out: ask again, deliberately this time.
          if (this.takingOver) {
            this.closeSocket(1000);
            void this.connect();
          } else {
            this.lostToAnotherTab(false, message.connector);
          }
        } else if (message.reason === "bad-token") {
          // The relay no longer knows this browser (forgotten, or a new passphrase): enroll again.
          this.stopped = true;
          this.remove(this.tokenKey(relay));
          this.setState({ status: "needs-enrollment", relay, notice: "rejected" });
        } else {
          // The relay and this library disagree about the protocol. The enrollment is fine; keep it.
          this.stopped = true;
          if (message.reason === "bad-hello") console.error("[tabwire] the relay rejected this page's hello; update the relay and @tabwire/page");
          this.setState({ status: "relay-outdated", relay });
        }
        return;
      case "call":
        this.send({ type: "ack", id: message.id }); // before running: proves this socket is alive
        void this.runCall(message);
        return;
      case "cancel":
        this.inFlight.get(message.id)?.abort();
        this.inFlight.delete(message.id);
        return;
    }
  }

  private async runCall(call: CallMessage): Promise<void> {
    const controller = new AbortController();
    this.inFlight.set(call.id, controller);
    const started = Date.now();
    this.debug(`call ${call.name} from ${call.client.name}`, call.arguments);
    const reply = (result: ReturnType<typeof toCallToolResult>) => {
      if (controller.signal.aborted) return this.debug(`call ${call.name} was cancelled by the relay`);
      this.debug(`call ${call.name} ${result.isError ? "failed" : "done"} in ${Date.now() - started} ms`, result);
      this.inFlight.delete(call.id);
      this.send({ type: "result", id: call.id, result });
    };

    const tool = this.tools.get(call.name);
    if (!tool) return reply(errorResult(`The tool "${call.name}" is no longer available in this page.`));

    if (this.options.beforeAgentCall) {
      try {
        const readOnly = tool.annotations?.readOnlyHint === true;
        await this.options.beforeAgentCall({ tool: call.name, args: call.arguments, client: call.client, readOnly, signal: controller.signal });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return reply(errorResult(fill(this.strings.refused, { message })));
      }
    }

    try {
      const value = await tool.execute(call.arguments, { client: call.client, signal: controller.signal });
      reply(toCallToolResult(value, this.strings));
    } catch (error) {
      reply(failure(error, this.strings));
    }
  }

  private send(message: PageMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private closeSocket(code: number): void {
    const ws = this.ws;
    this.ws = undefined;
    clearInterval(this.heartbeat);
    clearInterval(this.watch);
    clearTimeout(this.probeTimer);
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(code);
  }

  private retryLater(status: "connecting" | "unreachable"): void {
    const relay = this.relay;
    this.setState({ ...this.state, status, ...(relay ? { relay } : {}) });
    clearTimeout(this.reconnectTimer);
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  /** Coming back to the page: check the socket, or reconnect right away (Safari drops background sockets). */
  private onForeground(): void {
    if (this.lifetime.signal.aborted) return;
    if (this.ws?.readyState === WebSocket.OPEN) {
      if (this.state.status !== "connected") return;
      // The socket may have died while the page was in the background: probe it.
      const sentAt = Date.now();
      this.ws.send(HEARTBEAT_PING);
      clearTimeout(this.probeTimer);
      this.probeTimer = setTimeout(() => {
        if (this.lastPong < sentAt) this.reconnectNow();
      }, FOREGROUND_PROBE_MS);
      return;
    }
    if (!this.stopped && this.token && (this.state.status === "connecting" || this.state.status === "unreachable")) {
      this.backoffMs = 1_000;
      void this.connect();
    }
  }

  /**
   * Another tab has the connection: stay disconnected until told to take over.
   * `replaced`: this tab had it and lost it. If the other tab is a duplicate of
   * this one (browsers copy sessionStorage when duplicating a tab), they share a
   * tab id, so this tab takes a new one.
   */
  private lostToAnotherTab(replaced: boolean, connector = this.state.connector): void {
    this.stopped = true;
    this.takingOver = false;
    clearTimeout(this.reconnectTimer);
    if (replaced) this.tabId = tabIdentity(true);
    const relay = this.relay;
    this.setState({ status: "in-use-elsewhere", ...(relay ? { relay } : {}), ...(connector ? { connector } : {}) });
  }

  /** Drops a socket presumed dead and connects again right away. */
  private reconnectNow(): void {
    if (this.stopped) return;
    this.debug("socket presumed dead; reconnecting");
    this.closeSocket(4000);
    this.backoffMs = 1_000;
    this.setState({ ...this.state, status: "connecting" });
    void this.connect();
  }

  private scheduleToolsUpdate(): void {
    clearTimeout(this.toolsTimer);
    this.toolsTimer = setTimeout(() => {
      if (this.state.status === "connected") this.send({ type: "tools", tools: this.toolSpecs() });
    }, 50);
  }

  // ── Storage ────────────────────────────────────────────────────────────────

  private get token(): string | undefined {
    const relay = this.relay;
    return relay ? this.read(this.tokenKey(relay)) : undefined;
  }

  private tokenKey(relay: string): string {
    return `tabwire:token:${this.app}@${new URL(relay).origin}`;
  }

  private read(key: string): string | undefined {
    try {
      return this.storage?.getItem(key) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private write(key: string, value: string): void {
    try {
      this.storage?.setItem(key, value);
    } catch {
      // storage full or blocked: the user will be asked again next time
    }
  }

  private remove(key: string): void {
    try {
      this.storage?.removeItem(key);
    } catch {
      // ignore
    }
  }

  private initialState(): TabwireState {
    const relay = this.relay;
    if (!relay) return { status: "needs-relay" };
    return this.token ? { status: "connecting", relay } : { status: "needs-enrollment", relay };
  }

  private setState(next: TabwireState): void {
    if (next.status !== this.state.status || next.notice !== this.state.notice) {
      this.debug(`status: ${next.status}${next.notice ? ` (${next.notice})` : ""}`);
    }
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }

  private debug(...args: unknown[]): void {
    if (this.options.debug) console.debug("[tabwire]", ...args);
  }
}

const RELAY_KEY = "tabwire:relay";

/** Accepts "tabwire-relay.you.workers.dev" or a full URL; returns the origin, or undefined. */
export function normalizeRelay(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  try {
    // No scheme: https, except for a relay on this computer (`wrangler dev`), which is plain http.
    const bare = !/^[a-z]+:\/\//i.test(trimmed);
    let url = new URL(bare ? `https://${trimmed}` : trimmed);
    const loopback = LOOPBACK_HOSTS.includes(url.hostname);
    if (bare && loopback) url = new URL(`http://${trimmed}`);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

async function fetchInfo(relay: string): Promise<RelayInfo | "unreachable" | "not-a-relay"> {
  try {
    const res = await fetch(`${relay}/v1/info`, { cache: "no-store" });
    if (!res.ok) return "not-a-relay";
    const info: unknown = await res.json();
    if (!isRecord(info) || info.name !== "tabwire-relay" || typeof info.relayVersion !== "number" || !Array.isArray(info.protocols)) {
      return "not-a-relay";
    }
    return info as unknown as RelayInfo;
  } catch {
    return "unreachable";
  }
}

/** True at most once per cooldown per tab, so automatic reloads can't loop. */
function claimReload(): boolean {
  try {
    const last = Number(sessionStorage.getItem("tabwire:reloaded") ?? 0);
    if (Date.now() - last < RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem("tabwire:reloaded", String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

/** A stable id for this tab, surviving reloads (sessionStorage is per tab). `renew` replaces it. */
function tabIdentity(renew = false): string {
  const fresh = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
  try {
    const existing = renew ? null : sessionStorage.getItem("tabwire:tab");
    if (existing) return existing;
    const id = fresh();
    sessionStorage.setItem("tabwire:tab", id);
    return id;
  } catch {
    return fresh();
  }
}
