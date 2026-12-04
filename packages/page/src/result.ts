import { isRecord, type CallToolResult, type JsonObject } from "./protocol";
import { fill, type Strings } from "./strings";

/** Claude caps a tool result at 25,000 tokens; ~4 characters a token leaves headroom here. */
export const MAX_RESULT_CHARS = 90_000;
const SUMMARY_CHARS = 2_000;

/**
 * What a tool's `execute` may return:
 * - a full MCP `CallToolResult` (only `content`, `structuredContent`, `isError`, `_meta`), passed through;
 * - a string, sent as text;
 * - any other JSON value, sent as `structuredContent` (objects) plus a text copy;
 * - nothing, sent as a short "Done."
 */
export type ToolReturn = CallToolResult | string | number | boolean | null | undefined | JsonObject | unknown[];

/**
 * A full MCP result: a `content` array of typed blocks. Checked strictly, so app
 * data that happens to have a `content` field (a note, a document) is sent as
 * data rather than mistaken for a result.
 */
export function isCallToolResult(value: unknown): value is CallToolResult {
  if (!isRecord(value) || !Array.isArray(value.content)) return false;
  if (!value.content.every((block) => isRecord(block) && typeof block.type === "string")) return false;
  const allowed = new Set(["content", "structuredContent", "isError", "_meta"]);
  return Object.keys(value).every((key) => allowed.has(key));
}

export function toCallToolResult(value: unknown, strings: Strings): CallToolResult {
  return enforceSize(wrap(value, strings), strings);
}

function wrap(value: unknown, strings: Strings): CallToolResult {
  if (isCallToolResult(value)) return value;
  if (value === undefined || value === null) return text(strings.noResult);
  if (typeof value === "string") return text(value);
  if (typeof value !== "object") return text(String(value));
  // JSON: objects also go out as structuredContent, with a shortened text copy for clients that only read text.
  const json = JSON.stringify(value);
  if (!isRecord(value)) return text(json);
  const short = json.length > SUMMARY_CHARS ? `${json.slice(0, SUMMARY_CHARS)}… (full result in structuredContent)` : json;
  return { content: [{ type: "text", text: short }], structuredContent: value as JsonObject };
}

export function errorResult(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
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
