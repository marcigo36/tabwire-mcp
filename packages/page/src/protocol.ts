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
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

/** The MCP `CallToolResult`, as the page produces it. */
export interface CallToolResult {
  content: ContentBlock[];
  structuredContent?: JsonObject;
  isError?: boolean;
}

export interface CallingClient {
  /** OAuth client id: stable per client registration. */
  id: string;
  /** Display name from the client's registration. Self-asserted unless verified by CIMD. */
  name: string;
}

// ── Page → relay ─────────────────────────────────────────────────────────────

export interface HelloMessage {
  type: "hello";
  protocol: number;
  app: string;
  token: string;
  tools: ToolSpec[];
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

export interface ToolsMessage {
  type: "tools";
  tools: ToolSpec[];
}

/** Sent the moment a call arrives, before the tool runs; proves the socket is alive. */
export interface AckMessage {
  type: "ack";
  id: string;
}

export interface ResultMessage {
  type: "result";
  id: string;
  result: CallToolResult;
}

/** "Forget this browser": the relay deletes this socket's enrollment and closes it. */
export interface ForgetMessage {
  type: "forget";
}

export type PageMessage = HelloMessage | ToolsMessage | AckMessage | ResultMessage | ForgetMessage;

// ── Relay → page ─────────────────────────────────────────────────────────────

/** "in-use": another tab holds the connection; the hello didn't ask to take over. */
export type WelcomeRejection = "bad-token" | "unsupported-protocol" | "bad-hello" | "in-use";

export interface WelcomeMessage {
  type: "welcome";
  protocol: number;
  relayVersion: number;
  ok: boolean;
  reason?: WelcomeRejection;
  /** The app's MCP address, to add in any MCP client. */
  connector: string;
}

export interface CallMessage {
  type: "call";
  id: string;
  name: string;
  arguments: JsonObject;
  client: CallingClient;
  timeoutMs: number;
}

/** The relay gave up on a call (timeout, client went away); the page should drop it. */
export interface CancelMessage {
  type: "cancel";
  id: string;
}

export type RelayMessage = WelcomeMessage | CallMessage | CancelMessage;

/** WebSocket close codes the relay uses (4000–4999 is the application range). */
export const CloseCode = {
  Unauthorized: 4401,
  Forgotten: 4410,
  /** Another tab took the connection over (or this tab's own newer socket replaced this one). */
  Replaced: 4409,
  /** Another tab holds the connection. */
  InUse: 4423,
  Unresponsive: 4408,
  ProtocolError: 4400,
  TooLarge: 4413,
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
