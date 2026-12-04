import { describe, expect, it } from "vitest";
import { Tabwire, defaultStrings, normalizeRelay, toCallToolResult } from "../src/index";

describe("normalizeRelay", () => {
  it("defaults to https, but plain http for a relay on this computer", () => {
    expect(normalizeRelay("tabwire-relay.you.workers.dev")).toBe("https://tabwire-relay.you.workers.dev");
    expect(normalizeRelay("https://tabwire-relay.you.workers.dev/some/path ")).toBe("https://tabwire-relay.you.workers.dev");
    expect(normalizeRelay("localhost:8787")).toBe("http://localhost:8787");
    expect(normalizeRelay("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  });

  it("rejects plain http elsewhere and non-addresses", () => {
    expect(normalizeRelay("http://example.com")).toBeUndefined();
    expect(normalizeRelay("")).toBeUndefined();
    expect(normalizeRelay("not a url at all")).toBeUndefined();
  });
});

describe("toCallToolResult", () => {
  it("wraps plain return values", () => {
    expect(toCallToolResult("hi", defaultStrings)).toEqual({ content: [{ type: "text", text: "hi" }] });
    expect(toCallToolResult(undefined, defaultStrings)).toEqual({ content: [{ type: "text", text: "Done." }] });
    expect(toCallToolResult({ a: 1 }, defaultStrings)).toEqual({ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { a: 1 } });
  });

  it("passes full results through and refuses oversized ones", () => {
    const full = { content: [{ type: "text", text: "x" }], isError: true };
    expect(toCallToolResult(full, defaultStrings)).toBe(full);
    const huge = toCallToolResult({ blob: "x".repeat(200_000) }, defaultStrings);
    expect(huge.isError).toBe(true);
  });
});

describe("Tabwire", () => {
  it("starts by asking for a relay, and validates names", () => {
    const tw = new Tabwire({ app: "demo", storage: sessionStorage, autoConnect: false });
    expect(tw.getState().status).toBe("needs-relay");
    expect(() => new Tabwire({ app: "Not Valid" })).toThrow();
    expect(() => tw.registerTool({ name: "bad name", description: "", execute: () => "" })).toThrow();
  });

  it("uses a provider's fixed relay and wants enrollment", () => {
    const tw = new Tabwire({ app: "demo", relay: "https://relay.example.com", storage: sessionStorage, autoConnect: false });
    expect(tw.getState()).toEqual({ status: "needs-enrollment", relay: "https://relay.example.com" });
  });

  it("strips execute and fills a default schema in the specs it sends", async () => {
    const tw = new Tabwire({ app: "demo", storage: sessionStorage, autoConnect: false });
    const off = tw.registerTool({ name: "hello", description: "Say hello", confirm: true, execute: () => "hello" });
    expect(tw.toolSpecs()).toEqual([{ name: "hello", description: "Say hello", confirm: true, inputSchema: { type: "object", properties: {} } }]);
    expect((await tw.callTool("hello")).content).toEqual([{ type: "text", text: "hello" }]);
    off();
    expect(tw.toolSpecs()).toEqual([]);
  });

  it("turns a thrown error into an error result", async () => {
    const tw = new Tabwire({ app: "demo", storage: sessionStorage, autoConnect: false });
    tw.registerTool({ name: "boom", description: "", execute: () => { throw new Error("nope"); } });
    const result = await tw.callTool("boom");
    expect(result.isError).toBe(true);
    expect(result.content[0]).toEqual({ type: "text", text: "The app reported an error: nope" });
  });
});
