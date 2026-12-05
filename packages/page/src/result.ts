import { isContentBlock, isRecord, type CallToolResult, type JsonObject, type JsonValue } from "./protocol.js";
import { fill, type Strings } from "./strings.js";

/** Claude caps a tool result at 25,000 tokens; ~4 characters a token leaves headroom here. */
export const MAX_RESULT_CHARS = 90_000;
/**
 * The text copy of a structured result is cut after this. Some clients (reportedly Cursor) read
 * only the text, so it carries the whole JSON for all but very large results.
 */
const SUMMARY_CHARS = 40_000;

/**
 * What a tool's `execute` may return:
 * - a full MCP `CallToolResult` (only `content`, `structuredContent`, `isError`, `_meta`), passed through;
 * - a string, sent as text;
 * - any other JSON value, sent as `structuredContent` (objects) plus a text copy;
 * - nothing, sent as a short "Done."
 */
export type ToolReturn = CallToolResult | string | number | boolean | null | undefined | object;

/**
 * A full MCP result: a `content` array of typed blocks. Checked strictly, so app
 * data that happens to have a `content` field (a note, a document) is sent as
 * data rather than mistaken for a result.
 */
export function isCallToolResult(value: unknown): value is CallToolResult {
  if (!isRecord(value) || !Array.isArray(value.content)) return false;
  // Only well-formed MCP blocks: a malformed one would be rejected by the AI client after the tool ran.
  if (!value.content.every(isContentBlock)) return false;
  // `{ content: [] }` alone is more likely app data than an empty result.
  if (value.content.length === 0 && !("structuredContent" in value) && !("isError" in value)) return false;
  const allowed = new Set(["content", "structuredContent", "isError", "_meta"]);
  return Object.keys(value).every((key) => allowed.has(key));
}

export interface WrapOptions {
  /** The tool declares an outputSchema: any JSON value (not only an object) goes out as structuredContent. */
  structured?: boolean;
}

export function toCallToolResult(value: unknown, strings: Strings, options: WrapOptions = {}): CallToolResult {
  return enforceSize(wrap(value, strings, options), strings);
}

function wrap(value: unknown, strings: Strings, options: WrapOptions): CallToolResult {
  if (isCallToolResult(value)) return value;
  // A tool with an outputSchema that allows null returns it as structuredContent, as MCP expects.
  if (value === null && options.structured) return { ...text("null"), structuredContent: null };
  if (value === undefined || value === null) return text(strings.noResult);
  if (options.structured && typeof value !== "object") return { ...text(typeof value === "string" ? value : String(value)), structuredContent: value as JsonValue };
  if (typeof value === "string") return text(value);
  if (typeof value !== "object") return text(String(value));
  // As JSON, the way it will travel: a Date becomes its ISO string, a Map an object, a Set an array.
  const json = JSON.stringify(value, toJsonValue);
  if (json === undefined) return text(strings.noResult);
  const data = JSON.parse(json) as unknown;
  if (options.structured && !isRecord(data)) return { ...text(typeof data === "string" ? data : summary(json)), structuredContent: data as JsonValue };
  if (typeof data === "string") return text(data);
  if (!isRecord(data)) return text(json);
  // Objects also go out as structuredContent, with a shortened text copy for clients that only read text.
  return { content: [{ type: "text", text: summary(json) }], structuredContent: data as JsonObject };
}

/** The text copy of a structured result: shortened, since the full value travels as structuredContent. */
function summary(json: string): string {
  return json.length > SUMMARY_CHARS ? `${json.slice(0, SUMMARY_CHARS)}… (full result in structuredContent)` : json;
}

/** JSON.stringify's replacer for values it would otherwise drop or garble. */
function toJsonValue(_key: string, value: unknown): unknown {
  if (value instanceof Map) return Object.fromEntries(value);
  if (value instanceof Set) return [...value];
  if (typeof value === "bigint") return value.toString();
  return value;
}

export function errorResult(message: string): CallToolResult {
  // Capped: a multi-megabyte message (a validator dumping a document) would make the result too large to send.
  return { content: [{ type: "text", text: message.length > 2_000 ? `${message.slice(0, 2_000)}…` : message }], isError: true };
}

export function failure(error: unknown, strings: Strings): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return errorResult(fill(strings.failed, { message }));
}

function text(t: string): CallToolResult {
  return { content: [{ type: "text", text: t }] };
}

function enforceSize(result: CallToolResult, strings: Strings): CallToolResult {
  const size = JSON.stringify(result).length;
  if (size <= MAX_RESULT_CHARS) return result;
  return errorResult(fill(strings.tooLarge, { size: `${Math.round(size / 1024)} KB` }));
}
