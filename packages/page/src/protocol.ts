/**
 * The page ↔ relay wire protocol (spec: "Wire protocol: page to relay").
 *
 * One WebSocket per tab to `wss://<relay>/v1/page?app=<app>`, carrying the JSON
 * messages below. MCP never crosses this link. Heartbeats are the literal text
 * frames "ping" → "pong", answered by the Durable Object's auto-response so an
 * idle page never wakes it.
 */

/** Bumped only for incompatible changes to the messages below. */
export const PROTOCOL_VERSION = 1;

export const HEARTBEAT_PING = "ping";
export const HEARTBEAT_PONG = "pong";
export const HEARTBEAT_INTERVAL_MS = 30_000;

/** Messages are capped well under the 32 MiB Workers allow. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

export const DEFAULT_CALL_TIMEOUT_MS = 20_000;
/** A call not acknowledged within this time means the socket is dead; the relay drops it and tries again. */
export const CALL_ACK_TIMEOUT_MS = 4_000;
export const MAX_CALL_TIMEOUT_MS = 120_000;
/**
 * The page runs a call only if `run` arrives within this long after it sent its
 * `ack`, measured on its own clock. A `run` that sat in a frozen tab is refused,
 * so a call can't start after the relay has answered the AI.
 */
export const RUN_WINDOW_MS = 5_000;

/** App ids appear in URLs and Durable Object names. */
export const APP_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

export function isValidAppId(app: string): boolean {
  return APP_ID_PATTERN.test(app);
}

/** Tool names, as MCP allows them. */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

/** Hosts that mean "this computer": plain http is fine for them. */
export const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * A tool as the page declares it. The relay serves everything but `timeoutMs` to the AI client.
 * Approval is the client's job (per-tool permissions in its connector settings, guided by
 * `annotations`). An app that wants its own prompt shows it inside `execute` and raises `timeoutMs`.
 */
export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
  annotations?: ToolAnnotations;
  /** Per-call timeout, capped at {@link MAX_CALL_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** Passed through to the AI client as MCP declares them (MCP Apps use `_meta.ui`). */
  _meta?: JsonObject;
  icons?: JsonValue[];
  execution?: JsonObject;
}

/** A resource the AI can read, as MCP lists it (`uri`, `name`, and optionally `title`, `description`, `mimeType`, …). */
export interface ResourceSpec extends JsonObject {
  uri: string;
  name: string;
}

/** A family of resources addressed by an RFC 6570 URI template, as MCP lists it. */
export interface ResourceTemplateSpec extends JsonObject {
  uriTemplate: string;
  name: string;
}

/** A prompt the user can pick in their AI app, as MCP lists it (`name`, optional `arguments`, …). */
export interface PromptSpec extends JsonObject {
  name: string;
}

/**
 * Everything the page offers. The relay keeps the last one, so AI clients can list
 * it while every tab is closed. Resources and prompts come from an
 * MCP server exposed with `@tabwire/page/mcp`.
 */
export interface Catalog {
  tools: ToolSpec[];
  resources: ResourceSpec[];
  resourceTemplates: ResourceTemplateSpec[];
  prompts: PromptSpec[];
  /** Time limit for resource reads and prompts, in ms (default 20 s, at most 120 s). */
  readTimeoutMs?: number;
  /** The page's `instructions`, then an exposed MCP server's own, passed on to AI clients after the relay's. */
  instructions?: string;
}

/** Longest `instructions` a catalog carries. */
export const MAX_INSTRUCTIONS_CHARS = 4_000;

/** An MCP content block of a known type with the fields that type requires. */
export function isContentBlock(block: unknown): boolean {
  if (!isRecord(block) || typeof block.type !== "string") return false;
  switch (block.type) {
    case "text":
      return typeof block.text === "string";
    case "image":
    case "audio":
      return typeof block.data === "string" && typeof block.mimeType === "string";
    case "resource":
      return isRecord(block.resource) && typeof block.resource.uri === "string";
    case "resource_link":
      return typeof block.uri === "string" && typeof block.name === "string";
    default:
      return false;
  }
}

/** Caps on a catalog; the relay drops what's beyond them. */
export const MAX_TOOLS = 200;
export const MAX_RESOURCES = 500;
export const MAX_RESOURCE_TEMPLATES = 100;
export const MAX_PROMPTS = 200;

/** MCP methods the relay forwards to the page. Everything else it answers itself. */
export type CallMethod = "tools/call" | "resources/read" | "prompts/get";

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

/** The MCP `CallToolResult`, as the page produces it. */
export interface CallToolResult {
  content: ContentBlock[];
  /** Usually an object; any JSON value when the tool's outputSchema says so. */
  structuredContent?: JsonValue;
  isError?: boolean;
  _meta?: JsonObject;
}

export interface CallingClient {
  /** OAuth client id: the URL of the client's metadata document (CIMD). */
  id: string;
  /** Display name from the client's metadata document: self-asserted, while the id's host is real. */
  name: string;
}

// ── Page → relay ─────────────────────────────────────────────────────────────

export interface HelloMessage {
  type: "hello";
  protocol: number;
  app: string;
  token: string;
  catalog: Catalog;
  title: string;
  library: { name: string; version: string };
  /**
   * Stable per tab (kept in sessionStorage, so it survives reloads). The relay
   * gives the app's connection to one tab at a time and recognises that tab by
   * this id when it reconnects.
   */
  tabId: string;
  /**
   * false: an automatic connect or reconnect. Accepted only if this tab holds
   * the connection or no tab is connected. true: the user (or the app) asked to
   * use this tab, which disconnects the tab that held it.
   */
  takeOver: boolean;
}

/** The catalog changed (a tool registered, the MCP server's lists changed). */
export interface CatalogMessage {
  type: "catalog";
  catalog: Catalog;
}

/**
 * The answer to an offered call: what this page knows about that id.
 * - "new": never seen it; ready to run it when `run` arrives (within {@link RUN_WINDOW_MS}).
 * - "running": started it; the result follows.
 * - "refused": this page acknowledged it and will never run it (its `run` came too late,
 *   or never came). The relay may start over with a new id.
 * - "unknown": first heard of it from an asking offer, so `run` went to an earlier load of
 *   this tab. Whether it ran there can't be known.
 * A page that already finished the call sends its `result` instead.
 */
export interface AckMessage {
  type: "ack";
  id: string;
  state: "new" | "running" | "refused" | "unknown";
}

/**
 * How a call ended. A tool call always has a `result` (a `CallToolResult`, with
 * `isError` for failures). Other methods have the MCP result, or an `error` the
 * relay returns to the AI client as a JSON-RPC error.
 */
export interface ResultMessage {
  type: "result";
  id: string;
  result?: JsonObject;
  error?: { code: number; message: string };
}

/** "Forget this browser": the relay deletes this socket's enrollment and closes it. */
export interface ForgetMessage {
  type: "forget";
}

export type PageMessage = HelloMessage | CatalogMessage | AckMessage | ResultMessage | ForgetMessage;

// ── Relay → page ─────────────────────────────────────────────────────────────

/** "in-use": another tab holds the connection; the hello didn't ask to take over. */
export type WelcomeRejection = "bad-token" | "unsupported-protocol" | "bad-hello" | "in-use" | "too-large";

export interface WelcomeMessage {
  type: "welcome";
  protocol: number;
  relayVersion: number;
  ok: boolean;
  reason?: WelcomeRejection;
  /** The app's MCP address, to add in any MCP client. */
  connector: string;
}

/**
 * An offer, never an order: the page answers with `ack` (or the result, if it
 * already ran this id) and runs nothing until `run` arrives. The relay offers the
 * same id again after a socket drops, to learn what happened to it.
 */
export interface CallMessage {
  type: "call";
  id: string;
  /** The MCP method, and its params as the AI client sent them (for tools/call: `name` and `arguments`). */
  method: CallMethod;
  params: JsonObject;
  client: CallingClient;
  /** The page aborts the tool's signal after this long, counted from `run`. */
  timeoutMs: number;
  /**
   * `run` already went out for this id: the relay is asking what happened. A page
   * that doesn't know the id answers "unknown", never "new".
   */
  asking?: boolean;
}

/**
 * Go ahead with a call this socket acknowledged as "new". Sent at most once per
 * id, only while the relay still waits for the call.
 */
export interface RunMessage {
  type: "run";
  id: string;
}

/** The relay gave up on a call (timeout, the AI client went away): don't start it, or stop it. */
export interface CancelMessage {
  type: "cancel";
  id: string;
}

export type RelayMessage = WelcomeMessage | CallMessage | RunMessage | CancelMessage;

/** WebSocket close codes the relay uses (4000–4999 is the application range). */
export const CloseCode = {
  Unauthorized: 4401,
  Forgotten: 4410,
  /** Another tab took the connection over (or this tab's own newer socket replaced this one). */
  Replaced: 4409,
  /** Another tab holds the connection. */
  InUse: 4423,
  Unresponsive: 4408,
  /** The owner passphrase changed: the page reconnects, and its old token is refused. */
  PassphraseChanged: 4403,
  ProtocolError: 4400,
  TooLarge: 4413,
  /** The relay has no owner passphrase set (a deploy without the CLI). The page keeps its token and retries. */
  NotConfigured: 4503,
} as const;

// ── Relay HTTP surface the page uses ─────────────────────────────────────────

/** `GET /v1/info`, CORS-open: lets the connect dialog check reachability and version. */
export interface RelayInfo {
  name: "tabwire-relay";
  relayVersion: number;
  protocols: number[];
}

/** postMessage traffic between the page and the relay's enroll popup. */
export type EnrollMessage =
  | { type: "tabwire:enroll-ready" }
  | { type: "tabwire:enroll-hello"; app: string }
  | { type: "tabwire:enrolled"; app: string; token: string }
  | { type: "tabwire:enroll-cancelled"; app: string };

// ── JSON ─────────────────────────────────────────────────────────────────────

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
