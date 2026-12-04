import { ConnectDialog, confirmCall, type ConfirmDecision } from "./dialog";
import {
  CloseCode,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  PROTOCOL_VERSION,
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
import { defaultStrings, type Strings } from "./strings";

export const LIBRARY_NAME = "@tabwire/page";
export const LIBRARY_VERSION = "0.1.0";
/** The oldest relay this release works with. Raise it when the page needs a relay change. */
export const MIN_RELAY_VERSION = 1;

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_BACKOFF_MS = 30_000;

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
  /** The relay is older than this library needs. */
  | "relay-outdated";

export type TabwireNotice = "popup-blocked" | "rejected";

export interface TabwireState {
  status: TabwireStatus;
  /** The relay address, e.g. https://tabwire-relay.you.workers.dev. */
  relay?: string;
  /** This app's connector address to add in Claude. */
  connector?: string;
  /** A one-off note for the dialog to show. */
  notice?: TabwireNotice;
}

export interface ToolContext {
  /** The Claude client making the call. Its name is self-asserted. */
  client: CallingClient;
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
  /** Shown to Claude in messages such as "<title> isn't open". Defaults to document.title. */
  title?: string;
  /** Translations for any UI text. */
  strings?: Partial<Strings>;
  /** Where the relay address, token and approvals live. Defaults to localStorage. */
  storage?: Storage;
  /** Connect on construction when this browser is already enrolled. Default true. */
  autoConnect?: boolean;
}

/**
 * Exposes an app's tools to Claude through the user's own relay.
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

  constructor(options: TabwireOptions) {
    if (!isValidAppId(options.app)) throw new Error(`Tabwire: invalid app id "${options.app}"`);
    this.options = options;
    this.app = options.app;
    this.strings = { ...defaultStrings, ...options.strings };
    this.storage = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
    this.state = this.initialState();

    if (typeof window !== "undefined") {
      const nudge = () => this.onForeground();
      window.addEventListener("focus", nudge);
      window.addEventListener("online", nudge);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") nudge();
      });
    }
    if (options.autoConnect !== false && this.state.status === "connecting") queueMicrotask(() => this.connect());
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  /** Adds a tool, or replaces one with the same name. Returns a function that removes it. */
  registerTool<Args = any>(tool: PageTool<Args>): () => void {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`Tabwire: invalid tool name "${tool.name}"`);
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
   * Runs a tool directly, as the app itself: no relay, no confirmation. For an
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
    return () => this.listeners.delete(listener);
  }

  get relay(): string | undefined {
    if (this.options.relay && this.options.relay !== "user") return normalizeRelay(this.options.relay);
    return this.read(RELAY_KEY);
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
    if (this.token) void this.connect();
    return undefined;
  }

  /** Forgets the stored relay address so the dialog asks again. */
  clearRelay(): void {
    if (this.options.relay && this.options.relay !== "user") return;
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
        this.stopped = false;
        void this.connect();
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

  /** Connects if a relay and an enrollment token are known; otherwise updates the status. */
  async connect(): Promise<void> {
    this.stopped = false;
    const relay = this.relay;
    if (!relay) return this.setState({ status: "needs-relay" });
    if (!this.token) return this.setState({ status: "needs-enrollment", relay });
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.reconnectTimer);

    this.setState({ ...this.state, status: this.state.status === "unreachable" ? "unreachable" : "connecting", relay, notice: undefined });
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
    clearTimeout(this.reconnectTimer);
    this.closeSocket(1000);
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

    ws.addEventListener("open", () => {
      this.send({
        type: "hello",
        protocol: PROTOCOL_VERSION,
        app: this.app,
        token: this.token ?? "",
        tools: this.toolSpecs(),
        title: this.options.title ?? (typeof document === "undefined" ? this.app : document.title || this.app),
        library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
      });
      this.heartbeat = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(HEARTBEAT_PING), HEARTBEAT_INTERVAL_MS);
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string" || event.data === HEARTBEAT_PONG) return;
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
      this.ws = undefined;
      clearInterval(this.heartbeat);
      for (const controller of this.inFlight.values()) controller.abort();
      this.inFlight.clear();
      if (this.stopped) return;
      if (event.code === CloseCode.Unauthorized || event.code === CloseCode.Forgotten) return; // handled via welcome / forget
      this.retryLater(this.state.status === "connected" ? "connecting" : "unreachable");
    });
  }

  private onRelayMessage(message: RelayMessage, relay: string): void {
    switch (message.type) {
      case "welcome":
        if (message.ok) {
          this.backoffMs = 1_000;
          this.setState({ status: "connected", relay, connector: message.connector });
          if (isForeground()) this.send({ type: "active" });
        } else if (message.reason === "unsupported-protocol") {
          this.stopped = true;
          this.setState({ status: "relay-outdated", relay });
        } else {
          // The relay no longer knows this token (forgotten or revoked): enroll again.
          this.stopped = true;
          this.remove(this.tokenKey(relay));
          this.setState({ status: "needs-enrollment", relay, notice: "rejected" });
        }
        return;
      case "call":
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
    const reply = (result: ReturnType<typeof toCallToolResult>) => {
      if (controller.signal.aborted) return; // the relay already gave up
      this.inFlight.delete(call.id);
      this.send({ type: "result", id: call.id, result });
    };

    const tool = this.tools.get(call.name);
    if (!tool) return reply(errorResult(`The tool "${call.name}" is no longer available in this page.`));

    if (tool.confirm && !this.isAlwaysAllowed(call.client.id, tool.name)) {
      const decision: ConfirmDecision = await confirmCall(this, tool, call, controller.signal);
      if (decision === "deny") return reply(errorResult(this.strings.declined));
      if (decision === "always") this.allowAlways(call.client.id, tool.name);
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

  /** Coming back to the page: report `active`, or reconnect right away (Safari drops background sockets). */
  private onForeground(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      if (this.state.status === "connected") this.send({ type: "active" });
      return;
    }
    if (!this.stopped && this.token && (this.state.status === "connecting" || this.state.status === "unreachable")) {
      this.backoffMs = 1_000;
      void this.connect();
    }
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

  private isAlwaysAllowed(clientId: string, tool: string): boolean {
    return this.allowList().includes(`${clientId} ${tool}`);
  }

  private allowAlways(clientId: string, tool: string): void {
    this.write(`tabwire:allow:${this.app}`, JSON.stringify([...new Set([...this.allowList(), `${clientId} ${tool}`])]));
  }

  private allowList(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.read(`tabwire:allow:${this.app}`) ?? "[]");
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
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
    this.state = next;
    for (const listener of this.listeners) listener(next);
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
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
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

function isForeground(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
}
