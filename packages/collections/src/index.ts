import { Validator, type Schema } from "@cfworker/json-schema";
import { MAX_RESULT_CHARS, type CallToolResult, type JsonObject, type Tabwire } from "@tabwire/page";
import { PatchError, applyPatch, deepClone, readPatch } from "./patch";
import { MAX_STRING_CHARS, fieldSizes, largeStringPaths, omitLargeStrings, project, touchesAny } from "./size";

export { applyPatch, readPatch, PatchError, type PatchOperation } from "./patch";
export { MAX_STRING_CHARS } from "./size";

export type FieldError = string | { path: string; message: string };

export type ApplyResult = { ok: true; version?: string } | { ok: false; errors: FieldError[] };
export type CreateResult = { ok: true; id: string; version?: string } | { ok: false; errors: FieldError[] };

type MaybePromise<T> = T | Promise<T>;

export interface CollectionOptions<Item, Summary = unknown> {
  /** Singular, snake_case: "character" → list_characters, get_character, … */
  name: string;
  /** Plural for the list tool. Defaults to `name + "s"`. */
  plural?: string;
  /** Guidance for the AI about these items, added to every tool description. */
  description?: string;
  /** JSON Schema (2020-12) of one item. Patched and created items are checked against it. */
  schema: JsonObject;
  /** Short summaries for the list tool, e.g. `{ id, name }`. */
  list: () => MaybePromise<Summary[]>;
  get: (id: string) => MaybePromise<Item | undefined | null>;
  /** Any opaque string that changes whenever the item does. Defaults to a hash of the item. */
  version?: (id: string) => MaybePromise<string | undefined | null>;
  /** Validate and save `next` through the app's normal save path. */
  apply: (id: string, next: Item) => MaybePromise<ApplyResult>;
  create?: (item: Item) => MaybePromise<CreateResult>;
  remove?: (id: string) => MaybePromise<void>;
}

/** Versions kept per item for undo. */
const HISTORY_PER_ITEM = 20;
/** Changes remembered by undo_last_change, across collections. */
const UNDO_DEPTH = 50;

interface UndoEntry {
  /** The collection that made the change. */
  owner: symbol;
  /** Undo this change; resolves to the tool result. */
  undo: () => Promise<CallToolResult>;
}

interface SharedUndo {
  stack: UndoEntry[];
  /** Collections using it; the undo tool goes away with the last one. */
  users: number;
  removeTool: () => void;
}

/** One undo stack per page, shared by every collection, so one undo tool serves them all. */
const sharedUndo = new WeakMap<Tabwire, SharedUndo>();

function joinUndo(tw: Tabwire, owner: symbol): { stack: UndoEntry[]; leave: () => void } {
  let shared = sharedUndo.get(tw);
  if (!shared) {
    const stack: UndoEntry[] = [];
    const removeTool = tw.registerTool({
      name: "undo_last_change",
      title: "Undo last change",
      description:
        "Undo the most recent change made through these tools (a create or an update) in any collection, restoring the previous version. Call it again to step further back. Refuses if the item was changed elsewhere since.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      execute: async () => {
        const entry = stack.pop();
        if (!entry) return text("There is nothing to undo.", { undone: false });
        return entry.undo();
      },
    });
    shared = { stack, users: 0, removeTool };
    sharedUndo.set(tw, shared);
  }
  const joined = shared;
  joined.users++;
  return {
    stack: joined.stack,
    leave: () => {
      // This collection's changes can't be undone once its tools are gone.
      for (let i = joined.stack.length - 1; i >= 0; i--) if (joined.stack[i]!.owner === owner) joined.stack.splice(i, 1);
      if (--joined.users > 0) return;
      joined.removeTool();
      sharedUndo.delete(tw);
    },
  };
}

/**
 * Generates list/get/create/update/delete tools for one kind of item from the
 * app's own data functions, plus a shared `undo_last_change`. Any storage works.
 * Returns a function that removes the tools.
 */
export function exposeCollection<Item extends object, Summary = unknown>(tw: Tabwire, options: CollectionOptions<Item, Summary>): () => void {
  const { name, schema } = options;
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`exposeCollection: "${name}" must be snake_case`);
  const plural = options.plural ?? `${name}s`;
  const guidance = options.description ? `\n\n${options.description}` : "";
  const validator = new Validator(schema as Schema, "2020-12", false);
  const history = new Map<string, Item[]>();
  /** The version each item had after this helper last wrote it; undo refuses if it changed since. */
  const lastWritten = new Map<string, string | undefined>();
  const owner = Symbol(name);
  const undo = joinUndo(tw, owner);

  const versionOf = async (id: string, item?: Item | null): Promise<string | undefined> => {
    if (options.version) return (await options.version(id)) ?? undefined;
    const current = item ?? (await options.get(id));
    return current ? hashJson(current) : undefined;
  };

  const notFound = (id: string) => error(`No ${name} with id "${id}". Use list_${plural} to see the ids.`);

  const validate = (item: unknown): FieldError[] =>
    validator
      .validate(item)
      .errors.filter((e) => !["properties", "items", "allOf", "anyOf", "oneOf", "$ref", "prefixItems"].includes(e.keyword))
      .slice(0, 20)
      .map((e) => ({ path: e.instanceLocation.replace(/^#/, ""), message: e.error }));

  const remember = (id: string, previous: Item) => {
    const versions = history.get(id) ?? [];
    versions.push(deepClone(previous));
    if (versions.length > HISTORY_PER_ITEM) versions.shift();
    history.set(id, versions);
  };

  const pushUndo = (run: UndoEntry["undo"]) => {
    undo.stack.push({ owner, undo: run });
    if (undo.stack.length > UNDO_DEPTH) undo.stack.shift();
  };

  const removers: Array<() => void> = [];

  removers.push(
    tw.registerTool({
      name: `list_${plural}`,
      title: `List ${plural}`,
      description: `List every ${name} as a short summary with its id. Use get_${name} for the full item.${guidance}`,
      inputSchema: {
        type: "object",
        properties: { offset: { type: "integer", minimum: 0, description: "Skip this many, to continue a long list" } },
      },
      annotations: { readOnlyHint: true },
      execute: async ({ offset = 0 }: { offset?: number }) => {
        const all = await options.list();
        const rest = all.slice(offset);
        // As many as fit in one result; the rest come with a larger offset.
        let shown = rest.length;
        let result = listResult(rest.slice(0, shown), offset, all.length, [name, plural]);
        while (shown > 1 && resultSize(result) > MAX_RESULT_CHARS) {
          shown = Math.ceil(shown / 2);
          result = listResult(rest.slice(0, shown), offset, all.length, [name, plural]);
        }
        return result;
      },
    }),
  );

  removers.push(
    tw.registerTool({
      name: `get_${name}`,
      title: `Get ${name}`,
      description:
        `Read one ${name} and its version. Pass \`fields\` (JSON Pointers such as "/stats/strength") to read only part of a large item. ` +
        `Strings over ${MAX_STRING_CHARS / 1024} KB come back as {"$omitted": "…"} and can't be patched.${guidance}`,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          fields: { type: "array", items: { type: "string" }, description: 'JSON Pointers, e.g. ["/name", "/stats"]' },
        },
        required: ["id"],
      },
      annotations: { readOnlyHint: true },
      execute: async ({ id, fields }: { id: string; fields?: string[] }) => {
        const item = await options.get(id);
        if (!item) return notFound(id);
        const version = await versionOf(id, item);
        if (fields?.length) {
          const picked = project(item, fields);
          const { value } = omitLargeStrings(picked.fields);
          const note = picked.missing.length ? ` Not found: ${picked.missing.join(", ")}.` : "";
          const result = text(`${name} ${id}, version ${version}.${note}\n${JSON.stringify(value)}`, { id, version: version ?? null, fields: value as JsonObject });
          if (resultSize(result) <= MAX_RESULT_CHARS) return result;
          return error(`These fields are too large to read at once (${kb(resultSize(result))}). Ask for fewer. Their sizes: ${fieldSizes(value, true)}.`);
        }
        const { value } = omitLargeStrings(item);
        // The result carries the item twice: as text, and as structuredContent.
        const result = text(`${name} ${id}, version ${version}:\n${JSON.stringify(value)}`, { id, version: version ?? null, item: value as JsonObject });
        if (resultSize(result) <= MAX_RESULT_CHARS) return result;
        return error(`This ${name} is too large to read whole (${kb(resultSize(result))}). Ask for \`fields\`. Largest fields: ${fieldSizes(value)}.`);
      },
    }),
  );

  if (options.create) {
    const create = options.create;
    removers.push(
      tw.registerTool({
        name: `create_${name}`,
        title: `Create ${name}`,
        description: `Create a ${name}. \`item\` must match the ${name} schema.${options.remove ? " Can be undone with undo_last_change." : ""}${guidance}`,
        inputSchema: { type: "object", properties: { item: schema }, required: ["item"] },
        annotations: { readOnlyHint: false, destructiveHint: false },
        execute: async ({ item }: { item: Item }) => {
          const errors = validate(item);
          if (errors.length) return invalid(errors);
          const result = await create(item);
          if (!result.ok) return invalid(result.errors);
          const version = result.version ?? (await versionOf(result.id));
          lastWritten.set(result.id, version);
          if (options.remove) {
            const removeItem = options.remove;
            pushUndo(async () => {
              const current = await options.get(result.id);
              if (!current) return error(`Nothing to undo: ${name} ${result.id} no longer exists.`, { undone: false });
              if ((await versionOf(result.id, current)) !== lastWritten.get(result.id)) return conflictOnUndo(name, result.id);
              await removeItem(result.id);
              lastWritten.delete(result.id);
              return text(`Undid the creation of ${name} ${result.id}.`, { undone: true, id: result.id });
            });
          }
          return text(`Created ${name} ${result.id}, version ${version}.`, { id: result.id, version: version ?? null });
        },
      }),
    );
  }

  removers.push(
    tw.registerTool({
      name: `update_${name}`,
      title: `Update ${name}`,
      description:
        `Change a ${name} with an RFC 6902 JSON Patch, against the version you read with get_${name}. ` +
        `If the ${name} changed since, nothing is applied and you get the new version: read it again and redo the patch. ` +
        `Validation errors come back per field; fix the patch and resend. Can be undone with undo_last_change.${guidance}`,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          version: { type: "string", description: `The version returned by get_${name}` },
          patch: {
            type: "array",
            description: 'e.g. [{"op": "replace", "path": "/stats/strength", "value": 14}]',
            items: {
              type: "object",
              properties: {
                op: { enum: ["add", "remove", "replace", "move", "copy", "test"] },
                path: { type: "string" },
                from: { type: "string" },
                value: {},
              },
              required: ["op", "path"],
            },
          },
        },
        required: ["id", "version", "patch"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      execute: async ({ id, version, patch }: { id: string; version: string; patch: unknown }) => {
        const item = await options.get(id);
        if (!item) return notFound(id);
        const current = await versionOf(id, item);
        if (current !== version) {
          return error(`This ${name} changed since you read it: it is now version ${current}, not ${version}. Read it again with get_${name} and redo the patch.`, {
            conflict: true,
            currentVersion: current ?? null,
          });
        }

        let next: Item;
        try {
          const operations = readPatch(patch);
          const off = largeStringPaths(item);
          const blocked = operations.find((op) => op.op !== "test" && (touchesAny(op.path, off) || ("from" in op && touchesAny(op.from, off))));
          if (blocked) return error(`${blocked.path} holds or contains an omitted large value, which can't be patched. Patch other fields only.`);
          next = applyPatch(item, operations);
        } catch (e) {
          if (e instanceof PatchError) return error(`The patch doesn't apply: ${e.message}. Nothing was changed.`);
          throw e;
        }

        const errors = validate(next);
        if (errors.length) return invalid(errors);
        const result = await options.apply(id, next);
        if (!result.ok) return invalid(result.errors);

        const newVersion = result.version ?? (await versionOf(id));
        lastWritten.set(id, newVersion);
        remember(id, item);
        pushUndo(async () => {
          const current = await options.get(id);
          if (!current) return error(`Nothing to undo: ${name} ${id} no longer exists.`, { undone: false });
          if ((await versionOf(id, current)) !== lastWritten.get(id)) return conflictOnUndo(name, id);
          const previous = history.get(id)?.pop();
          if (!previous) return error(`No earlier version of ${name} ${id} is kept.`);
          const restored = await options.apply(id, previous);
          if (!restored.ok) {
            history.get(id)?.push(previous);
            return invalid(restored.errors);
          }
          const restoredVersion = restored.version ?? (await versionOf(id));
          lastWritten.set(id, restoredVersion);
          return text(`Restored ${name} ${id} to its previous version (now version ${restoredVersion}).`, { undone: true, id, version: restoredVersion ?? null });
        });
        return text(`Updated ${name} ${id}; it is now version ${newVersion}.`, { id, version: newVersion ?? null });
      },
    }),
  );

  if (options.remove) {
    const removeItem = options.remove;
    removers.push(
      tw.registerTool({
        name: `delete_${name}`,
        title: `Delete ${name}`,
        description: `Delete a ${name}. This can't be undone.${guidance}`,
        inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        annotations: { readOnlyHint: false, destructiveHint: true },
        execute: async ({ id }: { id: string }) => {
          if (!(await options.get(id))) return notFound(id);
          await removeItem(id);
          history.delete(id);
          lastWritten.delete(id);
          return text(`Deleted ${name} ${id}.`, { deleted: true, id });
        },
      }),
    );
  }

  return () => {
    for (const remove of removers) remove();
    undo.leave();
  };
}

function listResult(items: unknown[], offset: number, total: number, noun: [one: string, many: string]): CallToolResult {
  const end = offset + items.length;
  const what = total === 1 ? noun[0] : noun[1];
  const lines = items.slice(0, 50).map((s) => `- ${summaryLine(s)}`);
  const unlisted = items.length > 50 ? `\n…and ${items.length - 50} more in structuredContent.` : "";
  const range = offset > 0 || end < total ? ` (showing ${items.length ? `${offset + 1}–${end}` : "none"}${end < total ? `; call again with offset ${end} for the rest` : ""})` : "";
  return text(`${total} ${what}${range}:\n${lines.join("\n")}${unlisted}`, {
    items: items as JsonObject[],
    total,
    offset,
    ...(end < total ? { nextOffset: end } : {}),
  });
}

function resultSize(result: CallToolResult): number {
  return JSON.stringify(result).length;
}

function kb(chars: number): string {
  return `${Math.round(chars / 1024)} KB`;
}

function text(message: string, structured: JsonObject): CallToolResult {
  return { content: [{ type: "text", text: message }], structuredContent: structured };
}

function error(message: string, structured?: JsonObject): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true, ...(structured ? { structuredContent: structured } : {}) };
}

function invalid(errors: FieldError[]): CallToolResult {
  const list = errors.map((e) => (typeof e === "string" ? { path: "", message: e } : e));
  const lines = list.map((e) => `- ${e.path || "(item)"}: ${e.message}`).join("\n");
  return error(`Nothing was saved. Fix these and try again:\n${lines}`, { errors: list as unknown as JsonObject[] });
}

function conflictOnUndo(name: string, id: string): CallToolResult {
  return error(`Can't undo: ${name} ${id} was changed elsewhere after this change. Read it and fix it by hand instead.`, { conflict: true });
}

function summaryLine(summary: unknown): string {
  if (typeof summary !== "object" || summary === null) return String(summary);
  const s = summary as Record<string, unknown>;
  const label = s.name ?? s.title ?? s.label;
  return label !== undefined ? `${String(label)} (${String(s.id)})` : JSON.stringify(summary);
}

/** FNV-1a over canonical JSON: a cheap default version. */
export function hashJson(value: unknown): string {
  const json = canonical(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    h ^= json.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
