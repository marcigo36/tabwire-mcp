import { isRecord, type CallToolResult, type JsonObject } from "./protocol";
import { fill, type Strings } from "./strings";

/** Claude caps a tool result at 25,000 tokens; ~4 characters a token leaves headroom here. */
export const MAX_RESULT_CHARS = 90_000;
const SUMMARY_CHARS = 2_000;

/**
 * What a tool's `execute` may return:
 * - a full MCP `CallToolResult` (has a `content` array), passed through;
 * - a string, sent as text;
 * - any other JSON value, sent as `structuredContent` (objects) plus a text copy;
 * - nothing, sent as a short "Done."
 */
export type ToolReturn = CallToolResult | string | number | boolean | null | undefined | JsonObject | unknown[];

export function isCallToolResult(value: unknown): value is CallToolResult {
  return isRecord(value) && Array.isArray(value.content);
}

export function toCallToolResult(value: unknown, strings: Strings): CallToolResult {
  let result: CallToolResult;
  if (isCallToolResult(value)) result = value;
  else if (value === undefined || value === null) result = text(strings.noResult);
  else if (typeof value === "string") result = text(value);
  else if (typeof value === "number" || typeof value === "boolean") result = text(String(value));
  else {
    const json = JSON.stringify(value);
    result = { content: [{ type: "text", text: json.length > SUMMARY_CHARS ? `${json.slice(0, SUMMARY_CHARS)}… (full result in structuredContent)` : json }] };
    if (isRecord(value)) result.structuredContent = value as JsonObject;
    else result = { content: [{ type: "text", text: json }] };
  }
  return enforceSize(result, strings);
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
