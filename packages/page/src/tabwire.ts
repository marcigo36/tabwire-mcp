import { ConnectDialog } from "./dialog.js";
import {
  CloseCode,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  LOOPBACK_HOSTS,
  MAX_INSTRUCTIONS_CHARS,
  MAX_PROMPTS,
  MAX_RESOURCES,
  MAX_RESOURCE_TEMPLATES,
  MAX_TOOLS,
  PROTOCOL_VERSION,
  RUN_WINDOW_MS,
  TOOL_NAME_PATTERN,
  isRecord,
  isValidAppId,
  type CallMessage,
  type CallMethod,
  type CallToolResult,
  type Catalog,
  type PromptSpec,
  type ResourceSpec,
  type ResourceTemplateSpec,
  type ResultMessage,
  type CallingClient,
  type JsonObject,
  type JsonValue,
  type PageMessage,
  type RelayInfo,
  type RelayMessage,
  type ToolSpec,
} from "./protocol.js";
import { MAX_RESULT_CHARS, errorResult, failure, toCallToolResult, type ToolReturn } from "./result.js";
import { defaultStrings, fill, type Strings } from "./strings.js";
import { LIBRARY_VERSION } from "./version.js";

export { LIBRARY_VERSION };
export const LIBRARY_NAME = "@tabwire/page";
/** The oldest relay this release works with. Raise it when the page needs a relay change. */
export const MIN_RELAY_VERSION = 1;
/** The guide for users without a relay, which the connect dialog links to unless the app names its own. */
const SETUP_GUIDE_URL = "https://marcigo36.github.io/tabwire-mcp/setup";

const MAX_BACKOFF_MS = 30_000;
/** Coming back to the page, a socket that doesn't answer a ping this fast is replaced. */
const FOREGROUND_PROBE_MS = 3_000;
/** Without a pong for this long the socket is presumed dead (mobile browsers drop them silently). */
const PONG_STALE_MS = 2.5 * HEARTBEAT_INTERVAL_MS;
/** How often a connection checks on itself: a late tick means the browser froze the page. */
const WATCH_INTERVAL_MS = 5_000;
/** Longest the hello waits for an MCP server being exposed to list its tools. */
const CATALOG_HOLD_MS = 5_000;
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
/**
 * How long a finished or refused call is remembered. After a socket drops, the
 * relay offers the call again to learn what happened; it answers the AI within
 * 280 s, so it never asks later than this. Running calls are never forgotten.
 */
const CALL_MEMORY_MS = 10 * 60_000;

/**
 * A call this page was offered. "offered": acknowledged as new, waiting for
 * `run`. "refused": will never run here. Each id runs at most once.
 */
interface CallRecord {
  /** "unknown": first heard of from an asking offer; `run` went to an earlier load of this tab. */
  state: "offered" | "running" | "done" | "refused" | "unknown";
  call: CallMessage;
  /** The socket the "new" ack went out on, and when: `run` counts only there, within RUN_WINDOW_MS. */
  ackedOn?: WebSocket;
  ackedAt?: Moment;
  controller?: AbortController;
  answer?: Answer;
  /** When the state last changed. */
  changedAt: number;
}

/** How a call ended, as the result message carries it. */
type Answer = Pick<ResultMessage, "result" | "error">;

/** A point in time on two clocks. */
interface Moment {
  wall: number;
  mono: number;
}

function moment(): Moment {
  return { wall: Date.now(), mono: performance.now() };
}

/**
 * Time since `then`, by whichever clock says more: the wall clock keeps counting
 * while a device sleeps (some monotonic clocks don't), and the monotonic one
 * can't be set back. Erring long only makes the page refuse a late call.
 */
function msSince(then: Moment): number {
  return Math.max(Date.now() - then.wall, performance.now() - then.mono);
}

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
  | "relay-outdated"
  /** The app called {@link Tabwire.disconnect}: no connection until {@link Tabwire.connect} or {@link Tabwire.takeOver}. */
  | "disconnected";

export type TabwireNotice = "popup-blocked" | "rejected" | "stuck" | "too-large";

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
  /**
   * Aborted when the call's time is up or the AI client went away. Pass it to
   * `fetch`, and check it right before writing: a tool that writes after it
   * fired may change data the AI was told might not have changed.
   */
  signal: AbortSignal;
  /**
   * Unique per call, and each id runs at most once. An app that saves to its own
   * server can store it with the write and refuse a second write with the same id.
   */
  callId: string;
}

/** A call from an AI agent, as {@link TabwireOptions.beforeAgentCall} sees it. */
export interface AgentCall {
  /**
   * What the AI wants: to call a tool, read a resource (the page's own or an
   * exposed MCP server's) or get a prompt (an exposed MCP server's).
   */
  kind: "tool" | "resource" | "prompt";
  /** The tool or prompt name, or the resource URI. */
  name: string;
  args: JsonObject;
  /** The AI client making the call. Its name is self-asserted. */
  client: CallingClient;
  /** True for reads: tools marked `annotations: { readOnlyHint: true }`, and every non-tool call. */
  readOnly: boolean;
  /** Aborted when the call's time is up or the AI client went away. */
  signal: AbortSignal;
  /** The same id the tool will see. */
  callId: string;
}

/**
 * Resources and prompts, served by an MCP server. Set by
 * `exposeMcpServer` from `@tabwire/page/mcp`; one per page.
 */
export interface McpSource {
  resources: ResourceSpec[];
  resourceTemplates: ResourceTemplateSpec[];
  prompts: PromptSpec[];
  /** Time limit for its reads, in ms (default 20 s, at most 120 s). */
  timeoutMs?: number;
  /** The server's own instructions for the AI. */
  instructions?: string;
  /** Answers a read; throws to answer with an error (an `Error` with a numeric `code` keeps it). */
  request(method: Exclude<CallMethod, "tools/call">, params: JsonObject, context: ToolContext): Promise<JsonObject>;
}

/** A resource the AI (or the user, in their AI app) can read: a fixed URI and how to read it. */
export interface PageResource {
  /** Any absolute URI, such as `codex://format`. */
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
  /** Returns the contents: a string as text (`mimeType`, default text/plain), anything else as JSON. */
  read(context: ToolContext): string | JsonValue | Promise<string | JsonValue>;
}

export interface PageTool<Args = any> extends Omit<ToolSpec, "inputSchema" | "outputSchema"> {
  /**
   * JSON Schema for the arguments; defaults to an object with no properties. Any
   * object type works: a literal, one written `as const`, or a `JSONSchema7`.
   */
  inputSchema?: object;
  /** JSON Schema of `structuredContent`, if the tool declares one. */
  outputSchema?: object;
  execute(args: Args, context: ToolContext): ToolReturn | Promise<ToolReturn>;
}

export interface TabwireOptions {
  /** This app's id: lowercase letters, digits and dashes. Becomes `/s/<app>/mcp`. */
  app: string;
  /**
   * Told to the AI when it connects, before any call: how the app's data is
   * laid out, which tool to start with. Up to 4,000 characters, shared with an
   * exposed MCP server's own instructions (which follow).
   */
  instructions?: string;
  /**
   * `"user"` (the default) uses the relay address the user pastes in the connect
   * dialog. An app provider that hosts a relay passes its address instead.
   */
  relay?: "user" | string;
  /**
   * Where the connect dialog's "No relay yet?" link goes: Tabwire's setup guide by
   * default, which then names the app if you set `title`, or your own page. `false` hides it.
   */
  setupGuide?: string | false;
  /** The app's name, shown to the AI in messages such as "<title> isn't open", and in the setup guide. Defaults to document.title, which the guide doesn't get. */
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
  private readonly resources = new Map<string, PageResource>();
  private readonly listeners = new Set<(state: TabwireState) => void>();
  /** Calls offered recently, by id. */
  private readonly calls = new Map<string, CallRecord>();
  /** The current socket got a welcome. Until then the page sends nothing but its hello. */
  private welcomed = false;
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
  /** The catalog sent with the last hello, to catch changes made before the welcome. */
  private catalogInHello = "";
  /** The size of the catalog the relay refused as too large: a smaller one is tried again. */
  private refusedCatalogSize = 0;
  /** Resources and prompts from an exposed MCP server. */
  private mcpSource: McpSource | undefined;
  /** Exposed MCP servers still reading their first lists: the hello waits for them. */
  private catalogHolds = 0;
  private readonly catalogWaiters: (() => void)[] = [];
  private readonly catalogReleases = new Set<() => void>();
  /** The next hello asks to take the connection over from another tab. */
  private takingOver = false;
  /** Aborted by destroy(): removes every listener this instance added. */
  private readonly lifetime = new AbortController();

  constructor(options: TabwireOptions) {
    if (!isValidAppId(options.app)) throw new Error(`Tabwire: invalid app id "${options.app}"`);
    // A fixed relay the page can't use would leave the user asked for an address that changes nothing.
    if (options.relay && options.relay !== "user" && !isUsableFixedRelay(options.relay)) {
      throw new Error(`Tabwire: invalid relay "${options.relay}". Use https://, or http:// only for localhost.`);
    }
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
    // A microtask, so listeners and tools registered right after construction are in place. A
    // disconnect() called meanwhile wins.
    if (this.state.status === "connecting") {
      if (options.autoConnect === false) {
        // Stays off until the app calls connect() or takeOver(), even when the tab gains focus.
        this.stopped = true;
        this.state = { status: "disconnected", relay: this.state.relay };
      } else {
        queueMicrotask(() => {
          if (!this.stopped) void this.connect();
        });
      }
    }
  }

  // ── Tools ──────────────────────────────────────────────────────────────────

  /** Adds a tool, or replaces one with the same name. Returns a function that removes it. */
  registerTool<Args = any>(tool: PageTool<Args>): () => void {
    if (!TOOL_NAME_PATTERN.test(tool.name)) throw new Error(`Tabwire: invalid tool name "${tool.name}"`);
    this.tools.set(tool.name, tool as PageTool);
    this.scheduleCatalogUpdate();
    return () => {
      if (this.tools.get(tool.name) === tool) this.unregisterTool(tool.name);
    };
  }

  unregisterTool(name: string): void {
    if (this.tools.delete(name)) this.scheduleCatalogUpdate();
  }

  // ── Resources ──────────────────────────────────────────────────────────────

  /**
   * Adds a resource, or replaces one with the same URI. Returns a function that
   * removes it. Not every AI app lets the AI read resources on its own; for
   * something the AI must know, use `instructions` or a read-only tool.
   */
  registerResource(resource: PageResource): () => void {
    if (!isAbsoluteUri(resource.uri)) throw new Error(`Tabwire: invalid resource URI "${resource.uri}"`);
    this.resources.set(resource.uri, resource);
    this.scheduleCatalogUpdate();
    return () => {
      if (this.resources.get(resource.uri) === resource && this.resources.delete(resource.uri)) this.scheduleCatalogUpdate();
    };
  }

  /**
   * Serves resources and prompts from an MCP server, or stops with
   * `undefined`. Used by `exposeMcpServer` (`@tabwire/page/mcp`); call it again
   * whenever the server's lists change.
   */
  setMcpSource(source: McpSource | undefined): void {
    this.mcpSource = source;
    this.scheduleCatalogUpdate();
  }

  /** Stops serving `source`, if it's still the one served. */
  releaseMcpSource(source: McpSource): void {
    if (this.mcpSource === source) this.setMcpSource(undefined);
  }

  /**
   * Holds the hello until the returned function is called (at most 5 s): an MCP
   * server being exposed hasn't listed its tools yet. Used by `@tabwire/page/mcp`.
   */
  holdCatalog(): () => void {
    this.catalogHolds++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      this.catalogReleases.delete(release);
      if (--this.catalogHolds === 0) for (const wake of this.catalogWaiters.splice(0)) wake();
    };
    this.catalogReleases.add(release);
    const timer = setTimeout(release, CATALOG_HOLD_MS);
    return release;
  }

  private catalogSettled(): Promise<void> {
    if (this.catalogHolds === 0) return Promise.resolve();
    return new Promise((resolve) => this.catalogWaiters.push(resolve));
  }

  /** Everything this page offers, as sent to the relay, within the relay's caps. */
  catalog(): Catalog {
    const source = this.mcpSource;
    const tools = this.toolSpecs();
    if (tools.length > MAX_TOOLS) console.warn(`[tabwire] ${tools.length} tools; the relay keeps the first ${MAX_TOOLS}`);
    // The page's own resources first; an exposed server's resource with the same URI is hidden.
    const own = [...this.resources.values()].map(({ read: _read, ...spec }): ResourceSpec => spec);
    const theirs = (source?.resources ?? []).filter((resource) => !this.resources.has(resource.uri));
    const instructions = [this.options.instructions, source?.instructions].filter(Boolean).join("\n\n");
    if (instructions.length > MAX_INSTRUCTIONS_CHARS) console.warn(`[tabwire] instructions are ${instructions.length} characters; the relay keeps the first ${MAX_INSTRUCTIONS_CHARS}`);
    const catalog: Catalog = {
      tools: tools.slice(0, MAX_TOOLS),
      resources: [...own, ...theirs].slice(0, MAX_RESOURCES),
      resourceTemplates: (source?.resourceTemplates ?? []).slice(0, MAX_RESOURCE_TEMPLATES),
      prompts: (source?.prompts ?? []).slice(0, MAX_PROMPTS),
      ...(source?.timeoutMs ? { readTimeoutMs: source.timeoutMs } : {}),
      ...(instructions ? { instructions: instructions.slice(0, MAX_INSTRUCTIONS_CHARS) } : {}),
    };
    return catalog;
  }

  hasTool(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * Runs a tool directly, without the relay. For an app's own tests and
   * debugging. With `asAgent`, `beforeAgentCall` runs first, as for a call from
   * an AI, so you can test your guards. The arguments aren't checked against
   * the tool's schema: the relay does that.
   */
  async callTool(name: string, args: JsonObject = {}, options: { asAgent?: boolean; client?: CallingClient } = {}) {
    const tool = this.tools.get(name);
    if (!tool) return errorResult(`No tool named "${name}"`);
    const context: ToolContext = { client: options.client ?? { id: "local", name: "Local" }, signal: new AbortController().signal, callId: randomId() };
    if (options.asAgent) {
      const refusal = await this.askBeforeCall({ kind: "tool", name, args, readOnly: tool.annotations?.readOnlyHint === true }, context, () => false);
      if (refusal) return errorResult(refusal);
    }
    try {
      const value = await tool.execute(args, context);
      // The same shape the AI gets.
      return toCallToolResult(value, this.strings, { structured: tool.outputSchema !== undefined });
    } catch (error) {
      return failure(error, this.strings);
    }
  }

  /** The tool list as sent to the relay. */
  toolSpecs(): ToolSpec[] {
    return [...this.tools.values()].map(({ execute: _execute, inputSchema, outputSchema, ...rest }) => ({
      ...rest,
      // As JSON, the way they travel: `undefined` fields dropped, read-only arrays plain.
      inputSchema: inputSchema ? (JSON.parse(JSON.stringify(inputSchema)) as JsonObject) : { type: "object", properties: {} },
      ...(outputSchema ? { outputSchema: JSON.parse(JSON.stringify(outputSchema)) as JsonObject } : {}),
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

  /**
   * Where the dialog's "No relay yet?" link goes, or undefined when the app hid it.
   * Tabwire's own guide gets the app's `title`, so it can say "go back to Recipe Box".
   * Only a title the app set: document.title can hold the user's own data, such as
   * an email address, and this link leaves for another site.
   */
  get setupGuide(): string | undefined {
    if (this.options.setupGuide === false) return undefined;
    if (this.options.setupGuide) return this.options.setupGuide;
    const url = new URL(SETUP_GUIDE_URL);
    if (this.options.title) url.searchParams.set("app", this.options.title);
    return url.href;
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
    // Already the connected tab, on a live socket: nothing to take.
    if (this.state.status === "connected" && this.ws?.readyState === WebSocket.OPEN) return;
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
    // Nothing to connect with: a take-over asked for now doesn't wait for a later connect().
    if (!relay || !this.token) this.takingOver = false;
    if (!relay) return this.setState({ status: "needs-relay" });
    if (!this.token) return this.setState({ status: "needs-enrollment", relay });
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.reconnectTimer);

    this.setState({
      ...this.state,
      // Still unreachable while retrying, unless this try is for a smaller catalog: the relay was fine.
      status: this.state.status === "unreachable" && this.state.notice !== "too-large" ? "unreachable" : "connecting",
      relay,
      notice: this.stuckOpens >= STUCK_AFTER ? "stuck" : undefined,
    });
    const info = await fetchInfo(relay);
    // Disconnected, already connecting, or the relay changed meanwhile (setRelay): this attempt is stale.
    if (this.stopped || this.ws || this.relay !== relay) return;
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
    this.abortCalls();
    // Say so, rather than go on showing "connected".
    const { status, relay, connector } = this.state;
    if (status === "connected" || status === "connecting" || status === "unreachable") {
      this.setState({ status: "disconnected", ...(relay ? { relay } : {}), ...(connector ? { connector } : {}) });
    }
  }

  /** Disconnects and removes everything this instance added to the page: listeners, timers, the dialog. */
  destroy(): void {
    this.disconnect();
    this.calls.clear();
    for (const release of [...this.catalogReleases]) release();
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
    // The relay hears it only on a connected socket. Otherwise the token is dropped here; to end it
    // everywhere (a copy in use elsewhere), the owner changes the passphrase.
    if (this.ws?.readyState === WebSocket.OPEN && this.welcomed) this.send({ type: "forget" });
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
    this.welcomed = false;
    this.watchSocket(ws);

    ws.addEventListener("open", () => {
      this.stuckOpens = 0;
      // The hello carries the catalog: wait (briefly) for an exposed MCP server's first lists,
      // so a call waiting for this tab doesn't find its tool missing.
      const hello = () => {
        if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        const catalog = this.catalog();
        this.catalogInHello = JSON.stringify(catalog);
        this.send({
          type: "hello",
          protocol: PROTOCOL_VERSION,
          app: this.app,
          token: this.read(this.tokenKey(relay)) ?? "",
          catalog,
          title: this.options.title ?? (typeof document === "undefined" ? this.app : document.title || this.app),
          library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
          tabId: this.tabId,
          takeOver: this.takingOver,
        });
      };
      if (this.catalogHolds === 0) hello();
      else void this.catalogSettled().then(hello);
      this.lastPong = Date.now();
      this.heartbeat = setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastPong > PONG_STALE_MS) return this.reconnectNow();
        ws.send(HEARTBEAT_PING);
      }, HEARTBEAT_INTERVAL_MS);
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws || typeof event.data !== "string") return;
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
      clearTimeout(this.probeTimer);
      // A take-over asked for on a socket that never got its welcome isn't carried to later
      // reconnects: one minutes later would silently take the connection from the tab in use.
      if (!this.welcomed) this.takingOver = false;
      // Running calls go on: the relay offers them again on the next socket and gets the result then.
      if (this.stopped) return;
      if (event.code === CloseCode.Replaced) return this.lostToAnotherTab(true);
      // A hello over the relay's 4 MB message limit. (A catalog update it can't store, after the
      // welcome, reconnects below: the next hello gets the relay's exact answer.)
      if (event.code === CloseCode.TooLarge && !this.welcomed) return this.refusedAsTooLarge(relay);
      // A rejected hello is handled with its welcome; without one (a socket that never said hello in time), try again.
      if ((event.code === CloseCode.Unauthorized && this.welcomed) || event.code === CloseCode.Forgotten) return;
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
    let welcomeBy: number | undefined;
    ws.addEventListener("open", () => (welcomeBy = Date.now() + OPEN_TIMEOUT_MS));
    this.watch = setInterval(() => {
      if (this.ws !== ws) return clearInterval(this.watch);
      this.forgetOldCalls();
      const now = Date.now();
      const resumed = now - lastTick > 3 * WATCH_INTERVAL_MS;
      lastTick = now;
      if (ws.readyState === WebSocket.CONNECTING) {
        if (resumed) openBy = now + OPEN_TIMEOUT_MS; // time spent frozen doesn't count
        else if (now > openBy) this.onStuckOpen(ws);
        return;
      }
      // Open, but no answer to the hello: the socket died on the way.
      if (ws.readyState === WebSocket.OPEN && !this.welcomed && welcomeBy !== undefined) {
        if (resumed) welcomeBy = now + OPEN_TIMEOUT_MS;
        else if (now > welcomeBy) {
          this.debug("no welcome from the relay; reconnecting");
          return this.reconnectNow();
        }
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
        this.welcomed = true;
        if (message.ok) {
          this.backoffMs = 1_000;
          this.takingOver = false;
          this.setState({ status: "connected", relay, connector: message.connector });
          // Tools registered while the hello was on its way.
          if (JSON.stringify(this.catalog()) !== this.catalogInHello) this.send({ type: "catalog", catalog: this.catalog() });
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
          if (message.reason === "too-large") return this.refusedAsTooLarge(relay);
          this.setState({ status: "relay-outdated", relay });
        }
        return;
      case "call": {
        if (!this.welcomed) return;
        this.forgetOldCalls();
        const known = this.calls.get(message.id);
        if (!known) {
          // The relay asks about a call whose `run` went to an earlier load of this tab: nobody here knows.
          if (message.asking) {
            this.calls.set(message.id, { state: "unknown", call: message, changedAt: Date.now() });
            return this.send({ type: "ack", id: message.id, state: "unknown" });
          }
          this.calls.set(message.id, { state: "offered", call: message, ackedOn: this.ws, ackedAt: moment(), changedAt: Date.now() });
          return this.send({ type: "ack", id: message.id, state: "new" });
        }
        // Offered again: a socket dropped and the relay asks what happened. Never start over here:
        // a "run" for the earlier offer can no longer count.
        if (known.state === "offered") this.setCallState(known, "refused");
        if (known.state === "done") return this.send({ type: "result", id: message.id, ...known.answer });
        return this.send({ type: "ack", id: message.id, state: known.state as "running" | "refused" | "unknown" });
      }
      case "run": {
        const record = this.calls.get(message.id);
        if (record?.state !== "offered") return;
        // The go-ahead must come on the socket that acknowledged the offer, promptly. One that sat in
        // a frozen tab may come after the relay answered the AI: running it then would surprise everyone.
        if (record.ackedOn !== this.ws || !record.ackedAt || msSince(record.ackedAt) > RUN_WINDOW_MS) {
          this.debug(`${describeCall(record.call)}: the go-ahead came too late; not running it`);
          this.setCallState(record, "refused");
          return this.send({ type: "ack", id: message.id, state: "refused" });
        }
        void this.runCall(record);
        return;
      }
      case "cancel": {
        const record = this.calls.get(message.id);
        if (record?.state === "offered") this.setCallState(record, "refused");
        record?.controller?.abort();
        return;
      }
    }
  }

  private setCallState(record: CallRecord, state: CallRecord["state"]): void {
    record.state = state;
    record.changedAt = Date.now();
    // Settled calls don't need their socket, nor their arguments (up to megabytes); don't keep them alive.
    if (state !== "offered") record.ackedOn = undefined;
    if (state === "done" || state === "refused" || state === "unknown") record.call = { ...record.call, params: {} };
  }

  private async runCall(record: CallRecord): Promise<void> {
    const { call } = record;
    const controller = new AbortController();
    record.controller = controller;
    this.setCallState(record, "running");
    // The page keeps the time limit itself: the relay's cancel can be lost with its socket.
    const timer = setTimeout(() => controller.abort(), call.timeoutMs);
    // Also by the clock: after a freeze, the timer above fires late.
    const ranAt = moment();
    const outOfTime = () => controller.signal.aborted || msSince(ranAt) > call.timeoutMs;
    const started = Date.now();
    const what = describeCall(call);
    this.debug(`${what} from ${call.client.name}`, call.params);
    const reply = (answer: Answer) => {
      clearTimeout(timer);
      record.answer = answer;
      this.setCallState(record, "done");
      const failed = answer.error !== undefined || answer.result?.isError === true;
      this.debug(`${what} ${failed ? "failed" : "done"} in ${Date.now() - started} ms${controller.signal.aborted ? " (after it was cancelled)" : ""}`, answer);
      // On the current socket. If there's none, the relay offers the call again after reconnecting and gets this then.
      this.send({ type: "result", id: call.id, ...answer });
    };
    const context: ToolContext = { client: call.client, signal: controller.signal, callId: call.id };
    const params = call.params;

    if (call.method === "tools/call") {
      const name = String(params.name ?? "");
      const args = isRecord(params.arguments) ? (params.arguments as JsonObject) : {};
      const asResult = (result: CallToolResult) => reply({ result: result as unknown as JsonObject });
      const tool = this.tools.get(name);
      if (!tool) return asResult(errorResult(`The tool "${name}" is no longer available in this page.`));
      const refusal = await this.askBeforeCall({ kind: "tool", name, args, readOnly: tool.annotations?.readOnlyHint === true }, context, outOfTime);
      if (refusal) return asResult(errorResult(refusal));
      try {
        // A tool with an outputSchema gets its value as structuredContent, whatever its JSON type.
        asResult(toCallToolResult(await tool.execute(args, context), this.strings, { structured: tool.outputSchema !== undefined }));
      } catch (error) {
        asResult(failure(error, this.strings));
      }
      return;
    }

    // Reads: the page's own resources, or an exposed MCP server. Failures go back as JSON-RPC errors.
    // Capped: a huge message would make the result too large to send, and the socket would close over it.
    const fail = (message: string, code = INTERNAL_ERROR) => reply({ error: { code, message: message.slice(0, MAX_MESSAGE_CHARS) } });
    const own = call.method === "resources/read" ? this.resources.get(String(params.uri ?? "")) : undefined;
    const source = own ? { request: () => readOwn(own, context) } : this.mcpSource;
    // No MCP server (any more): the resource or prompt isn't there. "Not found", not "method not found":
    // the relay always declares both.
    if (!source) {
      return call.method === "resources/read" ? fail(`Resource ${String(params.uri ?? "")} not found.`, RESOURCE_NOT_FOUND) : fail(`Prompt ${String(params.name ?? "")} not found.`, INVALID_PARAMS);
    }
    const refusal = await this.askBeforeCall({ ...readTarget(call.method, params), readOnly: true }, context, outOfTime);
    if (refusal) return fail(refusal);
    try {
      const result = await source.request(call.method, params, context);
      const size = JSON.stringify(result).length;
      if (size > MAX_RESULT_CHARS) return fail(fill(this.strings.tooLarge, { size: `${Math.round(size / 1024)} KB` }));
      reply({ result });
    } catch (error) {
      // An MCP server's error code passes through; a page's own read may throw a DOMException, whose code isn't JSON-RPC.
      const code = !own && isRecord(error) && typeof error.code === "number" ? error.code : INTERNAL_ERROR;
      fail(error instanceof Error ? error.message : String(error), code);
    }
  }

  /**
   * Runs beforeAgentCall, if the app gave one. Returns the refusal message when it
   * refused, or when time ran out meanwhile (a user prompt, say): nothing runs late.
   */
  private async askBeforeCall(call: Omit<AgentCall, "client" | "signal" | "callId">, context: ToolContext, outOfTime: () => boolean): Promise<string | undefined> {
    if (!this.options.beforeAgentCall) return undefined;
    try {
      await this.options.beforeAgentCall({ ...call, client: context.client, signal: context.signal, callId: context.callId });
    } catch (error) {
      return fill(this.strings.refused, { message: error instanceof Error ? error.message : String(error) });
    }
    return outOfTime() ? "The call was cancelled before it ran. Nothing was changed." : undefined;
  }

  /** Before the welcome, only the hello goes out: the relay would refuse anything else and close the socket. */
  private send(message: PageMessage): void {
    if (message.type !== "hello" && !this.welcomed) return;
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private closeSocket(code: number): void {
    const ws = this.ws;
    this.ws = undefined;
    clearInterval(this.heartbeat);
    clearInterval(this.watch);
    clearTimeout(this.probeTimer);
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(code);
  }

  /** The relay won't ask about these calls any more: stop running tools, and never start offered ones. */
  private abortCalls(): void {
    for (const record of this.calls.values()) {
      if (record.state === "offered") this.setCallState(record, "refused");
      record.controller?.abort();
    }
  }

  /**
   * Settled calls are forgotten after CALL_MEMORY_MS; running ones only once the relay can't ask about
   * them any more (it answers within 280 s), so a tool that never settles doesn't stay forever.
   */
  private forgetOldCalls(): void {
    const cutoff = Date.now() - CALL_MEMORY_MS;
    for (const [id, record] of this.calls) if (record.changedAt < cutoff) this.calls.delete(id);
  }

  /**
   * The relay can't keep the catalog this hello sent. The app's own doing, not the relay's: updating
   * the relay wouldn't help, and the same catalog would be refused again. A smaller one is tried again.
   */
  private refusedAsTooLarge(relay: string): void {
    console.error("[tabwire] the relay can't store this page's tools, resources and prompts: together they're over 1 MB. Offer fewer.");
    this.stopped = true;
    // The retry for a smaller catalog is automatic: it must not take the connection from a tab in use.
    this.takingOver = false;
    clearTimeout(this.reconnectTimer);
    // Closed now, not when the relay's close arrives: that retry needs a new socket. Running calls go
    // on, as after any lost socket: the relay asks for them again if a smaller catalog connects in time.
    this.closeSocket(1000);
    this.refusedCatalogSize = this.catalogInHello.length;
    this.setState({ status: "unreachable", relay, notice: "too-large" });
    // Trimmed while the refused catalog was on its way.
    if (JSON.stringify(this.catalog()).length < this.refusedCatalogSize) this.scheduleCatalogUpdate();
  }

  private retryLater(status: "connecting" | "unreachable"): void {
    // An attempt failed: a take-over asked for during it isn't carried to later, automatic ones.
    this.takingOver = false;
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
    // Don't wait for the relay's close frame: "Use here" must work at once.
    this.closeSocket(1000);
    this.abortCalls();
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

  private scheduleCatalogUpdate(): void {
    clearTimeout(this.toolsTimer);
    this.toolsTimer = setTimeout(() => {
      if (this.state.status === "connected") this.send({ type: "catalog", catalog: this.catalog() });
      // Refused as too large: try again once the app offers less. (The relay measures the stored
      // form, so the length is an estimate; a catalog that only grows is never sent again.)
      else if (this.state.notice === "too-large" && JSON.stringify(this.catalog()).length < this.refusedCatalogSize) void this.connect();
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
    // Some browsers accept spaces in a host and percent-encode them; no real host has either.
    if (/[%\s]/.test(url.hostname)) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

async function fetchInfo(relay: string): Promise<RelayInfo | "unreachable" | "not-a-relay"> {
  try {
    // A relay address that swallows requests must not keep the dialog waiting for minutes.
    // (AbortSignal.timeout would be shorter, but iOS Safari has it only from 16.)
    // The limit covers the reply's body too: a server can send headers and then stall.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let info: unknown;
    try {
      const res = await fetch(`${relay}/v1/info`, { cache: "no-store", signal: controller.signal });
      if (!res.ok) return "not-a-relay";
      // Read first, so a stalled or dropped reply stays "unreachable"; then something that answered,
      // but not with JSON, is a website, not a relay.
      const text = await res.text();
      try {
        info = JSON.parse(text);
      } catch {
        return "not-a-relay";
      }
    } finally {
      clearTimeout(timer);
    }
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
/** crypto.randomUUID() exists only in secure contexts: not on a dev server opened at http://192.168.x.x. */
function randomId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

function tabIdentity(renew = false): string {
  try {
    const existing = renew ? null : sessionStorage.getItem("tabwire:tab");
    if (existing) return existing;
    const id = randomId();
    sessionStorage.setItem("tabwire:tab", id);
    return id;
  } catch {
    return randomId();
  }
}

/** JSON-RPC error codes, for reads that fail. */
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
/** MCP's "resource not found" (sent on as -32602 by the 2026-07-28 SDK). */
const RESOURCE_NOT_FOUND = -32002;
/** Longest error message a page sends. */
const MAX_MESSAGE_CHARS = 2_000;

/** `URL.canParse`, which iPads before iOS 17 don't have. */
function isAbsoluteUri(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  try {
    new URL(uri);
    return true;
  } catch {
    return false;
  }
}

/** A page resource's contents, as MCP's resources/read returns them. */
async function readOwn(resource: PageResource, context: ToolContext): Promise<JsonObject> {
  const value = await resource.read(context);
  if (value === undefined || typeof value === "string") {
    const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "text/plain";
    return { contents: [{ uri: resource.uri, mimeType, text: value ?? "" }] };
  }
  const text = JSON.stringify(value) ?? "null"; // a function or symbol stringifies to nothing
  const mimeType = "application/json";
  return { contents: [{ uri: resource.uri, mimeType, text }] };
}

/** What a read asks for, as beforeAgentCall sees it. */
function readTarget(method: Exclude<CallMethod, "tools/call">, params: JsonObject): Pick<AgentCall, "kind" | "name" | "args"> {
  if (method === "resources/read") return { kind: "resource", name: String(params.uri ?? ""), args: {} };
  return { kind: "prompt", name: String(params.name ?? ""), args: isRecord(params.arguments) ? (params.arguments as JsonObject) : {} };
}

/** For debug logs: "tools/call level_up", "resources/read note://1". */
function describeCall(call: CallMessage): string {
  const params = call.params;
  const target = call.method === "resources/read" ? params.uri : params.name;
  return `${call.method} ${String(target ?? "")}`;
}

/** An address an app can fix its relay to: one normalizeRelay accepts, with a real host name (no typo like "User"). */
function isUsableFixedRelay(relay: string): boolean {
  const address = normalizeRelay(relay);
  if (!address) return false;
  const host = new URL(address).hostname;
  return host.includes(".") || LOOPBACK_HOSTS.includes(host) || host.startsWith("[");
}
