import { formatPointer, getAt, isObject } from "./patch";

/** Strings longer than this many characters (data-URL portraits and the like) are replaced in results. */
export const MAX_STRING_CHARS = 32 * 1024;

export interface Omitted {
  $omitted: string;
}

/**
 * Returns a copy of `value` with every string over {@link MAX_STRING_CHARS}
 * replaced by `{ "$omitted": "image/png, 812 KB" }`, and the JSON Pointers
 * (relative to `base`) of what was left out.
 */
export function omitLargeStrings(value: unknown, base: string[] = []): { value: unknown; omitted: string[] } {
  const omitted: string[] = [];
  const walk = (v: unknown, path: string[]): unknown => {
    if (typeof v === "string") {
      if (v.length <= MAX_STRING_CHARS) return v;
      omitted.push(formatPointer(path));
      return { $omitted: describe(v) } satisfies Omitted;
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, [...path, String(i)]));
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])]));
    return v;
  };
  return { value: walk(value, base), omitted };
}

/** Pointers to every large string in an item: the paths a patch may not touch. */
export function largeStringPaths(item: unknown): string[] {
  return omitLargeStrings(item).omitted;
}

/** True when `pointer` is, contains, or lies inside one of `protectedPaths`. */
export function touchesAny(pointer: string, protectedPaths: readonly string[]): boolean {
  return protectedPaths.some((p) => p === pointer || p.startsWith(`${pointer}/`) || pointer === "" || pointer.startsWith(`${p}/`));
}

/** `{ "/name": …, "/stats/str": … }` for the requested pointers; missing ones map to null with a note. */
export function project(item: unknown, fields: readonly string[]): { fields: Record<string, unknown>; missing: string[] } {
  const out: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const pointer of fields) {
    const found = getAt(item, pointer);
    if (found.found) out[pointer] = found.value;
    else missing.push(pointer);
  }
  return { fields: out, missing };
}

/**
 * Approximate size of each top-level field, to suggest `fields` when an item
 * is too big. `keysArePointers`: the keys are already JSON Pointers (a `fields` read).
 */
export function fieldSizes(item: unknown, keysArePointers = false): string {
  if (!isObject(item)) return "";
  return Object.entries(item)
    .map(([k, v]) => [keysArePointers ? k : formatPointer([k]), JSON.stringify(v)?.length ?? 0] as const)
    .sort((a, b) => b[1] - a[1])
    .map(([pointer, n]) => `${pointer} (${n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`})`)
    .join(", ");
}

function describe(s: string): string {
  const kb = `${Math.round(s.length / 1024)} KB`; // characters, close to bytes for data URLs
  const mime = /^data:([\w.+-]+\/[\w.+-]+)[;,]/.exec(s)?.[1];
  return mime ? `${mime}, ${kb}` : `text, ${kb}`;
}
