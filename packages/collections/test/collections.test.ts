import { Tabwire, type JsonObject } from "@tabwire/page";
import { beforeEach, describe, expect, it } from "vitest";
import { applyPatch, exposeCollection, readPatch } from "../src/index";

interface Hero {
  id: string;
  name: string;
  level: number;
  tags: string[];
  portrait?: string;
  updatedAt: string;
}

const heroSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string", minLength: 1 },
    level: { type: "integer", minimum: 1, maximum: 20 },
    tags: { type: "array", items: { type: "string" } },
    portrait: { type: "string" },
    updatedAt: { type: "string" },
  },
  required: ["id", "name", "level", "tags"],
  additionalProperties: false,
};

let store: Map<string, Hero>;
let clock: number;
let tw: Tabwire;

function setup(extra: { appRejects?: boolean } = {}) {
  store = new Map([
    ["h1", { id: "h1", name: "Ayla", level: 3, tags: ["fighter"], updatedAt: "t0" }],
    ["h2", { id: "h2", name: "Bren", level: 1, tags: [], portrait: `data:image/png;base64,${"A".repeat(40_000)}`, updatedAt: "t0" }],
  ]);
  clock = 0;
  tw = new Tabwire({ app: "test-app", autoConnect: false });
  const save = (hero: Hero) => {
    const saved = { ...hero, updatedAt: `t${++clock}` }; // the app's own versioning: a timestamp
    store.set(hero.id, saved);
    return saved;
  };
  exposeCollection<Hero, { id: string; name: string }>(tw, {
    name: "hero",
    schema: heroSchema,
    list: () => [...store.values()].map((h) => ({ id: h.id, name: h.name })),
    get: (id) => store.get(id),
    version: (id) => store.get(id)?.updatedAt,
    apply: (_id, next) => {
      if (extra.appRejects && next.name === "Forbidden") return { ok: false, errors: [{ path: "/name", message: "that name is taken" }] };
      return { ok: true, version: save(next).updatedAt };
    },
    create: (item) => ({ ok: true, id: item.id, version: save(item).updatedAt }),
    remove: (id) => void store.delete(id),
  });
}

const call = async (name: string, args: JsonObject = {}) => {
  const result = await tw.callTool(name, args);
  return { ...result, text: result.content.map((c) => ("text" in c ? c.text : "")).join("") };
};

describe("JSON Patch", () => {
  const doc = { a: 1, list: [1, 2, 3], nested: { x: "y" } };

  it("applies every RFC 6902 operation to a copy", () => {
    const out = applyPatch(doc, readPatch([
      { op: "add", path: "/b", value: 2 },
      { op: "remove", path: "/list/0" },
      { op: "replace", path: "/nested/x", value: "z" },
      { op: "add", path: "/list/-", value: 4 },
      { op: "copy", from: "/a", path: "/c" },
      { op: "move", from: "/b", path: "/d" },
      { op: "test", path: "/d", value: 2 },
    ]));
    expect(out).toEqual({ a: 1, c: 1, d: 2, list: [2, 3, 4], nested: { x: "z" } });
    expect(doc).toEqual({ a: 1, list: [1, 2, 3], nested: { x: "y" } });
  });

  it("decodes ~0 and ~1 in pointers", () => {
    expect(applyPatch({ "a/b": 1, "c~d": 2 }, readPatch([{ op: "replace", path: "/a~1b", value: 3 }, { op: "remove", path: "/c~0d" }]))).toEqual({ "a/b": 3 });
  });

  it("names the failing operation", () => {
    expect(() => applyPatch(doc, readPatch([{ op: "replace", path: "/missing", value: 1 }]))).toThrow(/Operation 0 \(\/missing\)/);
    expect(() => applyPatch(doc, readPatch([{ op: "test", path: "/a", value: 2 }]))).toThrow(/test failed/);
    expect(() => readPatch([{ op: "frobnicate", path: "/a" }])).toThrow(/unknown op/);
  });
});

describe("exposeCollection", () => {
  beforeEach(() => setup());

  it("generates the tools, with one shared undo", () => {
    const names = tw.toolSpecs().map((t) => t.name);
    expect(names).toEqual(["undo_last_change", "list_heros", "get_hero", "create_hero", "update_hero", "delete_hero"]);
    expect(tw.toolSpecs().find((t) => t.name === "delete_hero")?.annotations).toMatchObject({ destructiveHint: true });
  });

  it("registers undo_last_change once however many collections there are", () => {
    exposeCollection(tw, { name: "spell", schema: { type: "object" }, list: () => [], get: () => undefined, apply: () => ({ ok: true }) });
    expect(tw.toolSpecs().filter((t) => t.name === "undo_last_change")).toHaveLength(1);
  });

  it("lists summaries and reads an item with its version", async () => {
    expect((await call("list_heros")).text).toContain("Ayla (h1)");
    const got = await call("get_hero", { id: "h1" });
    expect(got.structuredContent).toMatchObject({ id: "h1", version: "t0", item: { name: "Ayla" } });
  });

  it("reads only the requested fields", async () => {
    const got = await call("get_hero", { id: "h1", fields: ["/name", "/tags/0", "/nope"] });
    expect(got.structuredContent?.fields).toEqual({ "/name": "Ayla", "/tags/0": "fighter" });
    expect(got.text).toContain("Not found: /nope");
  });

  it("omits large strings and refuses patches that touch them", async () => {
    const got = await call("get_hero", { id: "h2" });
    expect((got.structuredContent?.item as JsonObject).portrait).toEqual({ $omitted: "image/png, 39 KB" });

    const touch = await call("update_hero", { id: "h2", version: "t0", patch: [{ op: "remove", path: "/portrait" }] });
    expect(touch.isError).toBe(true);
    expect(touch.text).toContain("can't be patched");
    const parent = await call("update_hero", { id: "h2", version: "t0", patch: [{ op: "replace", path: "", value: {} }] });
    expect(parent.isError).toBe(true);

    const other = await call("update_hero", { id: "h2", version: "t0", patch: [{ op: "replace", path: "/level", value: 2 }] });
    expect(other.isError).toBeFalsy();
    expect(store.get("h2")?.portrait?.length).toBeGreaterThan(40_000);
  });

  it("applies a patch against the version read", async () => {
    const res = await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/level", value: 4 }, { op: "add", path: "/tags/-", value: "leader" }] });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toEqual({ id: "h1", version: "t1" });
    expect(store.get("h1")).toMatchObject({ level: 4, tags: ["fighter", "leader"] });
  });

  it("reports a conflict when the item changed since it was read", async () => {
    store.set("h1", { ...store.get("h1")!, name: "Edited in the UI", updatedAt: "t-ui" });
    const res = await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/level", value: 5 }] });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toEqual({ conflict: true, currentVersion: "t-ui" });
    expect(store.get("h1")?.level).toBe(3);
  });

  it("returns schema errors per field and saves nothing", async () => {
    const res = await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/level", value: 99 }, { op: "add", path: "/extra", value: 1 }] });
    expect(res.isError).toBe(true);
    const errors = (res.structuredContent?.errors as Array<{ path: string }>).map((e) => e.path);
    expect(errors).toContain("/level");
    expect(store.get("h1")?.level).toBe(3);
  });

  it("passes on the app's own validation errors", async () => {
    setup({ appRejects: true });
    const res = await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/name", value: "Forbidden" }] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("/name: that name is taken");
  });

  it("undoes updates step by step, across collections, even with timestamp versions", async () => {
    await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/level", value: 4 }] });
    await call("update_hero", { id: "h1", version: "t1", patch: [{ op: "replace", path: "/level", value: 5 }] });
    expect((await call("undo_last_change")).isError).toBeFalsy();
    expect(store.get("h1")?.level).toBe(4);
    expect((await call("undo_last_change")).isError).toBeFalsy();
    expect(store.get("h1")?.level).toBe(3);
    expect((await call("undo_last_change")).text).toContain("nothing to undo");
  });

  it("refuses to undo over a change made elsewhere", async () => {
    await call("update_hero", { id: "h1", version: "t0", patch: [{ op: "replace", path: "/level", value: 4 }] });
    store.set("h1", { ...store.get("h1")!, updatedAt: "t-ui" });
    const res = await call("undo_last_change");
    expect(res.isError).toBe(true);
    expect(store.get("h1")?.level).toBe(4);
  });

  it("creates through create, validates first, and undoes a create by removing it", async () => {
    const bad = await call("create_hero", { item: { id: "h3", name: "", level: 1, tags: [] } });
    expect(bad.isError).toBe(true);
    const ok = await call("create_hero", { item: { id: "h3", name: "Cass", level: 1, tags: [] } });
    expect(ok.structuredContent).toMatchObject({ id: "h3" });
    expect(store.has("h3")).toBe(true);
    await call("undo_last_change");
    expect(store.has("h3")).toBe(false);
  });

  it("deletes through remove", async () => {
    expect((await call("delete_hero", { id: "h1" })).isError).toBeFalsy();
    expect(store.has("h1")).toBe(false);
    expect((await call("delete_hero", { id: "h1" })).isError).toBe(true);
  });

  it("undoes nothing for an item deleted since its change", async () => {
    await call("create_hero", { item: { id: "h3", name: "Cass", level: 1, tags: [] } });
    await call("delete_hero", { id: "h3" });
    const undo = await call("undo_last_change");
    expect(undo.isError).toBe(true);
    expect(undo.text).toContain("no longer exists");
  });
});

describe("result sizes", () => {
  it("asks for fields when an item is too large for one result, counting both copies", async () => {
    // About 50 KB of JSON: under the result limit once, over it twice (text plus structuredContent).
    const notes = Array.from({ length: 2_000 }, (_, i) => `note ${i} ${"x".repeat(15)}`);
    const big = new Tabwire({ app: "size-app", autoConnect: false });
    exposeCollection(big, {
      name: "doc",
      schema: { type: "object" },
      list: () => [],
      get: () => ({ id: "d1", notes }),
      apply: () => ({ ok: true }),
    });
    const result = await big.callTool("get_doc", { id: "d1" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Ask for `fields`");
  });

  it("names the requested fields by their own paths when they're too large", async () => {
    const big = new Tabwire({ app: "fields-app", autoConnect: false });
    const notes = Array.from({ length: 2_000 }, (_, i) => `note ${i} ${"x".repeat(15)}`);
    exposeCollection(big, { name: "doc", schema: { type: "object" }, list: () => [], get: () => ({ id: "d1", notes }), apply: () => ({ ok: true }) });
    const text = JSON.stringify((await big.callTool("get_doc", { id: "d1", fields: ["/notes"] })).content);
    expect(text).toContain("Their sizes: /notes (");
    expect(text).not.toContain("//notes");
  });

  it("pages a long list with offset", async () => {
    const many = new Tabwire({ app: "list-app", autoConnect: false });
    const rows = Array.from({ length: 3_000 }, (_, i) => ({ id: `row-${i}`, name: `Row number ${i} with a longer name to fill space` }));
    exposeCollection(many, { name: "row", schema: { type: "object" }, list: () => rows, get: () => undefined, apply: () => ({ ok: true }) });
    const first = await many.callTool("list_rows");
    expect(first.isError).toBeFalsy();
    const page = first.structuredContent as { items: unknown[]; total: number; nextOffset: number };
    expect(page.total).toBe(3_000);
    expect(page.items.length).toBeLessThan(3_000);
    expect(page.nextOffset).toBe(page.items.length);
    const second = await many.callTool("list_rows", { offset: page.nextOffset });
    expect((second.structuredContent as { offset: number }).offset).toBe(page.nextOffset);
  });
});

describe("undo_last_change lifecycle", () => {
  it("goes away with the last collection that used it", () => {
    const page = new Tabwire({ app: "undo-app", autoConnect: false });
    const options = { schema: { type: "object" }, list: () => [], get: () => undefined, apply: () => ({ ok: true as const }) };
    const offA = exposeCollection(page, { name: "apple", ...options });
    const offB = exposeCollection(page, { name: "pear", ...options });
    offA();
    expect(page.hasTool("undo_last_change")).toBe(true);
    offB();
    expect(page.hasTool("undo_last_change")).toBe(false);
  });
});

describe("patch safety", () => {
  it("keeps a __proto__ key an ordinary key", () => {
    const next = applyPatch({ a: 1 } as Record<string, unknown>, readPatch([{ op: "add", path: "/__proto__", value: { polluted: true } }]));
    expect(Object.getPrototypeOf(next)).toBe(Object.prototype);
    expect(Object.hasOwn(next, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

