import { afterEach, describe, expect, it, vi } from "vitest";
import { Tabwire, defaultStrings, errorResult, normalizeRelay, toCallToolResult } from "../src/index";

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

describe("errorResult", () => {
  it("caps a huge message, so the result can still be sent", () => {
    const text = (errorResult("x".repeat(5_000_000)).content[0] as { text: string }).text;
    expect(text.length).toBeLessThanOrEqual(2_001);
  });
});

describe("toCallToolResult", () => {
  it("wraps plain return values", () => {
    expect(toCallToolResult("hi", defaultStrings)).toEqual({ content: [{ type: "text", text: "hi" }] });
    expect(toCallToolResult(undefined, defaultStrings)).toEqual({ content: [{ type: "text", text: "Done." }] });
    expect(toCallToolResult({ a: 1 }, defaultStrings)).toEqual({ content: [{ type: "text", text: '{"a":1}' }], structuredContent: { a: 1 } });
  });

  it("treats app data with a content field as data, not as a finished result", () => {
    const note = { id: "n1", content: [{ type: "paragraph", text: "hi" }] };
    expect(toCallToolResult(note, defaultStrings).structuredContent).toEqual(note);
    expect(toCallToolResult({ content: ["not a block"] }, defaultStrings).structuredContent).toEqual({ content: ["not a block"] });
  });

  it("sends values the way JSON carries them: dates as text, maps as objects, sets as arrays", () => {
    const when = new Date("2026-12-04T10:00:00Z");
    expect(toCallToolResult(when, defaultStrings)).toEqual({ content: [{ type: "text", text: "2026-12-04T10:00:00.000Z" }] });
    const result = toCallToolResult({ when, tags: new Set(["a", "b"]), scores: new Map([["ayla", 3]]) }, defaultStrings);
    expect(result.structuredContent).toEqual({ when: "2026-12-04T10:00:00.000Z", tags: ["a", "b"], scores: { ayla: 3 } });
  });

  it("counts only MCP's content block types as a finished result", () => {
    const blocks = { content: [{ type: "paragraph", text: "hi" }] };
    expect(toCallToolResult(blocks, defaultStrings).structuredContent).toEqual(blocks);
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
    const off = tw.registerTool({ name: "hello", description: "Say hello", timeoutMs: 5000, execute: () => "hello" });
    expect(tw.toolSpecs()).toEqual([{ name: "hello", description: "Say hello", timeoutMs: 5000, inputSchema: { type: "object", properties: {} } }]);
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

  it("asks beforeAgentCall first when calling a tool as an AI would", async () => {
    const asked: unknown[] = [];
    const tw = new Tabwire({
      app: "demo",
      storage: sessionStorage,
      autoConnect: false,
      beforeAgentCall: ({ kind, name, args, readOnly, client }) => {
        asked.push({ kind, name, args, readOnly, client: client.name });
        if (!readOnly) throw new Error("Turn on AI edits first.");
      },
    });
    let ran = 0;
    tw.registerTool({ name: "write", description: "", execute: () => ++ran });
    tw.registerTool({ name: "read", description: "", annotations: { readOnlyHint: true }, execute: () => "ok" });

    expect(await tw.callTool("write")).toMatchObject({ content: [{ type: "text", text: "1" }] }); // no guard without asAgent
    const refused = await tw.callTool("write", { x: 1 }, { asAgent: true });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("Turn on AI edits first.");
    expect(ran).toBe(1);
    expect((await tw.callTool("read", {}, { asAgent: true, client: { id: "c", name: "Claude" } })).content).toEqual([{ type: "text", text: "ok" }]);
    expect(asked).toEqual([
      { kind: "tool", name: "write", args: { x: 1 }, readOnly: false, client: "Local" },
      { kind: "tool", name: "read", args: {}, readOnly: true, client: "Claude" },
    ]);
  });
});

/** A WebSocket the test drives by hand. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  private listeners = new Map<string, ((event: unknown) => void)[]>();
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = FakeSocket.CLOSED;
  }
  /** The relay closed the socket. */
  closedByRelay(code: number) {
    this.readyState = FakeSocket.CLOSED;
    for (const fn of this.listeners.get("close") ?? []) fn({ code, reason: "" });
  }
  hello() {
    return JSON.parse(this.sent.find((m) => m.includes('"hello"'))!) as { tabId: string; takeOver: boolean };
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    for (const fn of this.listeners.get("open") ?? []) fn({});
  }
  receive(data: string) {
    for (const fn of this.listeners.get("message") ?? []) fn({ data });
  }
}

describe("surviving a browser that freezes the page", () => {
  const relay = "https://relay.example.com";
  const enrolledStorage = () => {
    sessionStorage.clear();
    sessionStorage.setItem(`tabwire:token:demo@${relay}`, "token");
    return sessionStorage;
  };

  function setup() {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ name: "tabwire-relay", relayVersion: 1, protocols: [1] })));
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives up on sockets stuck connecting and says a reload helps", async () => {
    setup();
    const tw = new Tabwire({ app: "demo", relay, storage: enrolledStorage() });
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(16_000);
    expect(FakeSocket.instances[0].readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.instances).toHaveLength(2);
    expect(tw.getState().notice).toBeUndefined();

    await vi.advanceTimersByTimeAsync(16_000);
    expect(tw.getState()).toMatchObject({ status: "connecting", notice: "stuck" });
    tw.disconnect();
  });

  it("probes the socket after the page was frozen, and replaces it if no pong comes", async () => {
    setup();
    const tw = new Tabwire({ app: "demo", relay, storage: enrolledStorage() });
    await vi.advanceTimersByTimeAsync(0);
    const first = FakeSocket.instances[0];
    first.open();
    first.receive(JSON.stringify({ type: "welcome", protocol: 1, relayVersion: 1, ok: true, connector: `${relay}/s/demo/mcp` }));
    expect(tw.getState().status).toBe("connected");
    first.sent.length = 0;

    vi.setSystemTime(Date.now() + 60_000); // frozen for a minute: no timers ran
    await vi.advanceTimersByTimeAsync(5_000);
    expect(first.sent).toContain("ping");

    await vi.advanceTimersByTimeAsync(3_500);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(FakeSocket.instances).toHaveLength(2);
    tw.disconnect();
  });
});

describe("one tab at a time", () => {
  const relay = "https://relay.example.com";
  const welcome = (ok: boolean, reason?: string) =>
    JSON.stringify({ type: "welcome", protocol: 1, relayVersion: 1, ok, connector: `${relay}/s/demo/mcp`, ...(reason ? { reason } : {}) });

  function setup(options: Partial<ConstructorParameters<typeof Tabwire>[0]> = {}) {
    vi.useFakeTimers();
    FakeSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeSocket);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ name: "tabwire-relay", relayVersion: 1, protocols: [1] })));
    sessionStorage.clear();
    sessionStorage.setItem(`tabwire:token:demo@${relay}`, "token");
    return new Tabwire({ app: "demo", relay, storage: sessionStorage, ...options });
  }

  const claude = { id: "c", name: "Claude" };
  const offer = (socket: FakeSocket, id: string, name: string, timeoutMs = 20_000) =>
    socket.receive(JSON.stringify({ type: "call", id, method: "tools/call", params: { name, arguments: {} }, client: claude, timeoutMs }));
  const run = (socket: FakeSocket, id: string) => socket.receive(JSON.stringify({ type: "run", id }));
  const sentOf = (socket: FakeSocket, type: string) => socket.sent.filter((m) => m.startsWith("{")).map((m) => JSON.parse(m)).filter((m) => m.type === type);

  async function connected(tw: Tabwire): Promise<FakeSocket> {
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    socket.receive(welcome(true));
    expect(tw.getState().status).toBe("connected");
    return socket;
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("connects on its own without taking over, and waits when another tab has the connection", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    expect(socket.hello().takeOver).toBe(false);
    socket.receive(welcome(false, "in-use"));
    socket.closedByRelay(4423);
    expect(tw.getState().status).toBe("in-use-elsewhere");

    await vi.advanceTimersByTimeAsync(120_000);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1); // never retries on its own

    tw.takeOver();
    await vi.advanceTimersByTimeAsync(0);
    const again = FakeSocket.instances[1]!;
    again.open();
    expect(again.hello().takeOver).toBe(true);
    again.receive(welcome(true));
    expect(tw.getState().status).toBe("connected");
    tw.destroy();
  });

  it("stays disconnected after another tab takes over, with a new tab id", async () => {
    const tw = setup();
    const socket = await connected(tw);
    const before = socket.hello().tabId;
    socket.closedByRelay(4409);
    expect(tw.getState().status).toBe("in-use-elsewhere");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);

    tw.takeOver();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.instances[1]!.open();
    expect(FakeSocket.instances[1]!.hello().tabId).not.toBe(before);
    tw.destroy();
  });

  it("tries again when an app whose catalog was too large offers less, not more", async () => {
    const tw = setup();
    const big = tw.registerTool({ name: "big", description: "x", execute: () => "" });
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(welcome(false, "too-large"));
    socket.closedByRelay(4401);
    expect(tw.getState()).toMatchObject({ status: "unreachable", notice: "too-large" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1); // nothing changed, so no retry

    const more = tw.registerTool({ name: "more", description: "y", execute: () => "" });
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(1); // still growing: it would be refused again
    more();
    big();
    await vi.advanceTimersByTimeAsync(50);
    expect(tw.getState().status).toBe("connecting"); // the relay is fine: not "unreachable"
    await vi.advanceTimersByTimeAsync(50);
    const again = FakeSocket.instances[1]!;
    again.open();
    again.receive(welcome(true));
    expect(tw.getState().status).toBe("connected");
    tw.destroy();
  });

  it("tries again for a smaller catalog even before the relay has closed the refused socket", async () => {
    const tw = setup();
    const big = tw.registerTool({ name: "big", description: "x", execute: () => "" });
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(welcome(false, "too-large")); // the relay's close is still on its way
    big();
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(2);
    socket.closedByRelay(4401); // arrives late, and changes nothing
    const again = FakeSocket.instances[1]!;
    again.open();
    again.receive(welcome(true));
    expect(tw.getState().status).toBe("connected");
    tw.destroy();
  });

  it("tries again when the app trimmed its catalog while the refused hello was on its way", async () => {
    const tw = setup();
    const big = tw.registerTool({ name: "big", description: "x", execute: () => "" });
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    big(); // before the relay answers
    await vi.advanceTimersByTimeAsync(100);
    socket.receive(welcome(false, "too-large"));
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.instances).toHaveLength(2);
    tw.destroy();
  });

  it("never takes the connection over in its own retry for a smaller catalog", async () => {
    const tw = setup({ autoConnect: false });
    const big = tw.registerTool({ name: "big", description: "x", execute: () => "" });
    tw.takeOver(); // "Use here"
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    expect(socket.hello().takeOver).toBe(true);
    socket.receive(welcome(false, "too-large"));

    big(); // minutes later, maybe while another tab is in use
    await vi.advanceTimersByTimeAsync(100);
    const again = FakeSocket.instances[1]!;
    again.open();
    expect(again.hello().takeOver).toBe(false);
    tw.destroy();
  });

  it("reconnects, rather than stopping, when a catalog update is too large after the welcome", async () => {
    const tw = setup();
    const socket = await connected(tw);
    socket.closedByRelay(4413);
    expect(tw.getState().status).toBe("connecting");
    expect(tw.getState().notice).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.instances).toHaveLength(2); // its hello gets the relay's exact answer
    tw.destroy();
  });

  it("lets a running tool finish when the reconnect is refused as too large", async () => {
    const tw = setup();
    let signal: AbortSignal | undefined;
    let finish: (value: string) => void = () => {};
    tw.registerTool({ name: "slow", description: "", execute: (_args, context) => {
      signal = context.signal;
      return new Promise<string>((resolve) => (finish = resolve));
    } });
    const socket = await connected(tw);
    offer(socket, "call-1", "slow");
    run(socket, "call-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);

    socket.closedByRelay(4413); // a catalog update the relay couldn't store
    await vi.advanceTimersByTimeAsync(5_000);
    const again = FakeSocket.instances[1]!;
    again.open();
    again.receive(welcome(false, "too-large"));
    expect(signal?.aborted).toBe(false); // the relay asks for it again once a smaller catalog connects
    finish("done");
    tw.destroy();
  });

  it("stops, as too large, when the relay closes a hello over its message limit", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.closedByRelay(4413);
    expect(tw.getState()).toMatchObject({ status: "unreachable", notice: "too-large" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.instances).toHaveLength(1);
    tw.destroy();
  });

  it("keeps its token and retries when the relay has no passphrase set", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.instances[0]!.open();
    FakeSocket.instances[0]!.closedByRelay(4503);
    expect(tw.getState().status).toBe("unreachable");
    expect(sessionStorage.getItem(`tabwire:token:demo@${relay}`)).toBe("token");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.instances).toHaveLength(2);
    tw.destroy();
  });

  it("says a website that isn't a relay is not a relay, not unreachable", async () => {
    const tw = setup();
    vi.stubGlobal("fetch", async () => new Response("<!doctype html><p>An app</p>", { headers: { "Content-Type": "text/html" } }));
    expect(await tw.setRelay("app.example.com")).toBe("not-a-relay");
    tw.destroy();
  });

  it("with autoConnect off, stays disconnected until the app connects, even on focus", async () => {
    const tw = setup({ autoConnect: false });
    expect(tw.getState().status).toBe("disconnected");
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(0);
    void tw.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(1);
    tw.destroy();
  });

  it("forgets an unfinished take-over on disconnect", async () => {
    const tw = setup({ autoConnect: false });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline");
    });
    tw.takeOver(); // the relay can't be reached, so this doesn't get through
    await vi.advanceTimersByTimeAsync(0);
    tw.disconnect();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ name: "tabwire-relay", relayVersion: 1, protocols: [1] })));
    void tw.connect();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    expect(socket.hello().takeOver).toBe(false);
    tw.destroy();
  });

  it("keeps the enrollment when the relay doesn't understand the hello", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    vi.spyOn(console, "error").mockImplementation(() => {});
    socket.receive(welcome(false, "bad-hello"));
    expect(tw.getState().status).toBe("relay-outdated");
    expect(sessionStorage.getItem(`tabwire:token:demo@${relay}`)).toBe("token");
    tw.destroy();
  });

  it("runs beforeAgentCall before every call, and a throw refuses the call", async () => {
    const seen: { kind: string; name: string; readOnly: boolean }[] = [];
    let ran = 0;
    const tw = setup({
      beforeAgentCall: ({ kind, name, readOnly }) => {
        seen.push({ kind, name, readOnly });
        if (!readOnly) throw new Error("The user is editing. Try again in a minute.");
      },
    });
    tw.registerTool({ name: "read", description: "", annotations: { readOnlyHint: true }, execute: () => "data" });
    tw.registerTool({ name: "write", description: "", execute: () => void ran++ });
    const socket = await connected(tw);
    offer(socket, "1", "read");
    offer(socket, "2", "write");
    run(socket, "1");
    run(socket, "2");
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual([
      { kind: "tool", name: "read", readOnly: true },
      { kind: "tool", name: "write", readOnly: false },
    ]);
    expect(ran).toBe(0);
    const results = socket.sent.filter((m) => m.includes('"result"')).map((m) => JSON.parse(m));
    expect(results.find((r) => r.id === "1").result.content[0].text).toBe("data");
    const refused = results.find((r) => r.id === "2").result;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("The app didn't run this call: The user is editing. Try again in a minute.");
    tw.destroy();
  });

  it("serves reads from its MCP source, after asking beforeAgentCall", async () => {
    const seen: unknown[] = [];
    const tw = setup({ beforeAgentCall: ({ kind, name, readOnly, callId }) => void seen.push({ kind, name, readOnly, callId }) });
    tw.setMcpSource({
      resources: [{ uri: "note://1", name: "Note 1" }],
      resourceTemplates: [],
      prompts: [],
      request: async (method, params) => ({ contents: [{ uri: String(params.uri), text: `${method}: hi` }] }),
    });
    const socket = await connected(tw);
    expect(JSON.parse(socket.sent.find((m) => m.includes('"hello"'))!).catalog.resources).toEqual([{ uri: "note://1", name: "Note 1" }]);
    socket.receive(JSON.stringify({ type: "call", id: "r1", method: "resources/read", params: { uri: "note://1" }, client: claude, timeoutMs: 20_000 }));
    run(socket, "r1");
    await vi.advanceTimersByTimeAsync(0);
    expect(seen).toEqual([{ kind: "resource", name: "note://1", readOnly: true, callId: "r1" }]);
    expect(sentOf(socket, "result")).toEqual([{ type: "result", id: "r1", result: { contents: [{ uri: "note://1", text: "resources/read: hi" }] } }]);
    tw.destroy();
  });

  it("answers reads with an error when no MCP server is exposed, or when the app refuses", async () => {
    const tw = setup({ beforeAgentCall: ({ kind }) => { if (kind === "prompt") throw new Error("Not now."); } });
    const socket = await connected(tw);
    socket.receive(JSON.stringify({ type: "call", id: "r1", method: "resources/read", params: { uri: "note://1" }, client: claude, timeoutMs: 20_000 }));
    run(socket, "r1");
    tw.setMcpSource({ resources: [], resourceTemplates: [], prompts: [{ name: "greet" }], request: async () => ({ messages: [] }) });
    socket.receive(JSON.stringify({ type: "call", id: "p1", method: "prompts/get", params: { name: "greet" }, client: claude, timeoutMs: 20_000 }));
    run(socket, "p1");
    await vi.advanceTimersByTimeAsync(0);
    const results = sentOf(socket, "result");
    // Not found, never "method not found": the relay always declares resources and prompts.
    expect(results[0]).toMatchObject({ id: "r1", error: { code: -32002, message: "Resource note://1 not found." } });
    expect(results[1]).toMatchObject({ id: "p1", error: { message: "The app didn't run this call: Not now." } });
    tw.destroy();
  });

  it("acknowledges an offer and runs it only when told to, once", async () => {
    let runs = 0;
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => ++runs });
    const socket = await connected(tw);
    offer(socket, "1", "level_up");
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOf(socket, "ack")).toEqual([{ type: "ack", id: "1", state: "new" }]);
    expect(runs).toBe(0);
    run(socket, "1");
    run(socket, "1"); // a repeated go-ahead changes nothing
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    expect(sentOf(socket, "result")).toEqual([{ type: "result", id: "1", result: { content: [{ type: "text", text: "1" }] } }]);
    tw.destroy();
  });

  it("answers a call offered again after a dropped socket from its run, without running it again", async () => {
    let runs = 0;
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => ++runs });
    const first = await connected(tw);
    offer(first, "same", "level_up");
    run(first, "same");
    await vi.advanceTimersByTimeAsync(0);
    first.closedByRelay(4408); // the result may not have reached the relay
    await vi.advanceTimersByTimeAsync(2_000);
    const second = await connected(tw);
    offer(second, "same", "level_up"); // the relay asks what happened
    run(second, "same");
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(1);
    expect(sentOf(second, "result")).toEqual([{ type: "result", id: "same", result: { content: [{ type: "text", text: "1" }] } }]);
    expect(sentOf(second, "ack")).toEqual([]);
    tw.destroy();
  });

  it("says a call is still running when it's offered again mid-run", async () => {
    let finish!: () => void;
    const tw = setup();
    tw.registerTool({ name: "slow", description: "", execute: () => new Promise<string>((r) => (finish = () => r("done"))) });
    const first = await connected(tw);
    offer(first, "1", "slow");
    run(first, "1");
    await vi.advanceTimersByTimeAsync(0);
    first.closedByRelay(4408);
    await vi.advanceTimersByTimeAsync(2_000);
    const second = await connected(tw);
    offer(second, "1", "slow");
    expect(sentOf(second, "ack")).toEqual([{ type: "ack", id: "1", state: "running" }]);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOf(second, "result")).toEqual([{ type: "result", id: "1", result: { content: [{ type: "text", text: "done" }] } }]);
    tw.destroy();
  });

  it("refuses a go-ahead that comes too late, as after the page was frozen", async () => {
    let runs = 0;
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => ++runs });
    const socket = await connected(tw);
    offer(socket, "1", "level_up");
    vi.setSystemTime(Date.now() + 60_000); // frozen right after the ack, with the run in its buffer
    run(socket, "1");
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(0);
    expect(sentOf(socket, "ack").at(-1)).toEqual({ type: "ack", id: "1", state: "refused" });
    offer(socket, "1", "level_up"); // and says so if asked again
    expect(sentOf(socket, "ack").at(-1)).toEqual({ type: "ack", id: "1", state: "refused" });
    tw.destroy();
  });

  it("never runs an offer from an earlier socket", async () => {
    let runs = 0;
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => ++runs });
    const first = await connected(tw);
    offer(first, "1", "level_up"); // acknowledged, but the relay never heard
    first.closedByRelay(4408);
    await vi.advanceTimersByTimeAsync(2_000);
    const second = await connected(tw);
    run(second, "1"); // a go-ahead on a socket that didn't acknowledge it
    offer(second, "1", "level_up");
    run(second, "1");
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(0);
    expect(sentOf(second, "ack")).toEqual([
      { type: "ack", id: "1", state: "refused" },
      { type: "ack", id: "1", state: "refused" },
    ]);
    tw.destroy();
  });

  it("aborts a tool's signal at its timeout, without waiting for the relay's cancel", async () => {
    let signal!: AbortSignal;
    const tw = setup();
    tw.registerTool({ name: "slow", description: "", execute: (_args, context) => ((signal = context.signal), new Promise(() => {})) });
    const socket = await connected(tw);
    offer(socket, "1", "slow", 5_000);
    run(socket, "1");
    await vi.advanceTimersByTimeAsync(4_900);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(signal.aborted).toBe(true);
    tw.destroy();
  });

  it("gives tools and beforeAgentCall the call's id", async () => {
    const ids: string[] = [];
    const tw = setup({ beforeAgentCall: ({ callId }) => void ids.push(callId) });
    tw.registerTool({ name: "write", description: "", execute: (_args, { callId }) => void ids.push(callId) });
    const socket = await connected(tw);
    offer(socket, "abc", "write");
    run(socket, "abc");
    await vi.advanceTimersByTimeAsync(0);
    expect(ids).toEqual(["abc", "abc"]);
    tw.destroy();
  });

  it("sends nothing but its hello until the welcome", async () => {
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => 1 });
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    offer(socket, "1", "level_up");
    run(socket, "1");
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.sent.filter((m) => m.startsWith("{")).map((m) => JSON.parse(m).type)).toEqual(["hello"]);
    tw.destroy();
  });

  it("doesn't run the tool when the relay cancels while beforeAgentCall waits", async () => {
    let ran = false;
    let allow!: () => void;
    const tw = setup({ beforeAgentCall: () => new Promise<void>((r) => (allow = r)) });
    tw.registerTool({ name: "write", description: "", execute: () => void (ran = true) });
    const socket = await connected(tw);
    offer(socket, "1", "write");
    run(socket, "1");
    await vi.advanceTimersByTimeAsync(0);
    socket.receive(JSON.stringify({ type: "cancel", id: "1" }));
    allow(); // the user clicks Allow, too late
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toBe(false);
    tw.destroy();
  });

  it("sends tools registered while the hello was on its way", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    tw.registerTool({ name: "late", description: "", execute: () => "" });
    await vi.advanceTimersByTimeAsync(100);
    socket.receive(welcome(true));
    const tools = socket.sent.filter((m) => m.includes('"type":"catalog"')).map((m) => JSON.parse(m).catalog.tools.map((t: { name: string }) => t.name));
    expect(tools).toEqual([["late"]]);
    tw.destroy();
  });

  it("tries again when the relay closes a socket that never got its welcome", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.instances[0]!.closedByRelay(4401); // "No hello": the page was frozen before it could say it
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.instances).toHaveLength(2);
    tw.destroy();
  });

  it("replaces a socket whose welcome never comes", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.instances[0]!.open();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    tw.destroy();
  });

  it("stays disconnected when disconnect() comes right after construction", async () => {
    const tw = setup();
    tw.disconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(FakeSocket.instances).toHaveLength(0);
    tw.destroy();
  });

  it("shows that it disconnected, and connects again on takeOver", async () => {
    const tw = setup();
    await connected(tw);
    tw.disconnect();
    expect(tw.getState().status).toBe("disconnected");
    tw.takeOver();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    expect(socket.hello().takeOver).toBe(true);
    tw.destroy();
  });

  it("holds its hello until an MCP server being exposed has listed its tools", async () => {
    const tw = setup();
    const release = tw.holdCatalog();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    expect(socket.sent.filter((m) => m.includes('"hello"'))).toEqual([]);
    tw.registerTool({ name: "from_server", description: "", execute: () => 1 });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.hello()).toMatchObject({ catalog: { tools: [expect.objectContaining({ name: "from_server" })] } });
    tw.destroy();
  });

  it("keeps its catalog within the relay's caps", () => {
    const tw = setup();
    const resources = Array.from({ length: 600 }, (_, i) => ({ uri: `note://${i}`, name: `Note ${i}` }));
    tw.setMcpSource({ resources, resourceTemplates: [], prompts: [], request: async () => ({}) });
    expect(tw.catalog().resources).toHaveLength(500);
    tw.destroy();
  });

  it("answers 'unknown' when asked about a call it never saw, and never runs it", async () => {
    let runs = 0;
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => ++runs });
    const socket = await connected(tw);
    // `run` for this id went to an earlier load of this tab; this page can't know what happened.
    socket.receive(JSON.stringify({ type: "call", id: "x", method: "tools/call", params: { name: "level_up", arguments: {} }, client: claude, timeoutMs: 20_000, asking: true }));
    run(socket, "x");
    socket.receive(JSON.stringify({ type: "call", id: "x", method: "tools/call", params: { name: "level_up", arguments: {} }, client: claude, timeoutMs: 20_000, asking: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toBe(0);
    expect(sentOf(socket, "ack")).toEqual([
      { type: "ack", id: "x", state: "unknown" },
      { type: "ack", id: "x", state: "unknown" },
    ]);
    tw.destroy();
  });

  it("doesn't carry a take-over to later reconnects when its socket never got a welcome", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(welcome(false, "in-use")); // another tab has it
    socket.closedByRelay(4423);
    expect(tw.getState().status).toBe("in-use-elsewhere");
    tw.takeOver();
    await vi.advanceTimersByTimeAsync(0);
    const attempt = FakeSocket.instances.at(-1)!;
    attempt.open();
    expect(attempt.hello().takeOver).toBe(true);
    attempt.closedByRelay(1006); // dropped before the welcome: the relay unreachable, the tab frozen
    await vi.advanceTimersByTimeAsync(60_000);
    const later = FakeSocket.instances.at(-1)!;
    expect(later).not.toBe(attempt);
    later.open();
    expect(later.hello().takeOver).toBe(false);
    tw.destroy();
  });

  it("forgets settled calls after ten minutes, even when no new call comes", async () => {
    const tw = setup();
    tw.registerTool({ name: "level_up", description: "", execute: () => 1 });
    const socket = await connected(tw);
    offer(socket, "1", "level_up");
    run(socket, "1");
    await vi.advanceTimersByTimeAsync(0);
    const calls = (tw as unknown as { calls: Map<string, unknown> }).calls;
    expect(calls.size).toBe(1);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(calls.size).toBe(0);
    tw.destroy();
  });

  it("lets Use here work at once after an in-use answer, before the relay's close arrives", async () => {
    const tw = setup();
    await vi.advanceTimersByTimeAsync(0);
    const socket = FakeSocket.instances[0]!;
    socket.open();
    socket.receive(welcome(false, "in-use")); // no close frame follows
    tw.takeOver();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.instances).toHaveLength(2);
    tw.destroy();
  });

  it("drops a connect to the previous relay that answers after the user switched", async () => {
    const tw = setup({ relay: "user", autoConnect: false });
    sessionStorage.setItem("tabwire:relay", "https://old.example.com");
    sessionStorage.setItem("tabwire:token:demo@https://old.example.com", "old-token");
    sessionStorage.setItem("tabwire:token:demo@https://new.example.com", "new-token");
    let releaseOld!: () => void;
    vi.stubGlobal("fetch", async (url: string) => {
      if (String(url).startsWith("https://old.example.com")) await new Promise<void>((r) => (releaseOld = r));
      return new Response(JSON.stringify({ name: "tabwire-relay", relayVersion: 1, protocols: [1] }));
    });
    void tw.connect(); // the old relay is slow to answer
    await vi.advanceTimersByTimeAsync(0);
    await tw.setRelay("new.example.com");
    await vi.advanceTimersByTimeAsync(0);
    releaseOld();
    await vi.advanceTimersByTimeAsync(0);
    for (const socket of FakeSocket.instances) socket.open();
    expect(FakeSocket.instances.map((socket) => socket.url.toString())).toEqual(["wss://new.example.com/v1/page?app=demo"]);
    expect(FakeSocket.instances[0]!.hello()).toMatchObject({ takeOver: true });
    expect(JSON.parse(FakeSocket.instances[0]!.sent[0]!).token).toBe("new-token");
    tw.destroy();
  });

  it("removes its listeners and dialog on destroy", async () => {
    const tw = setup();
    const socket = await connected(tw);
    tw.openConnectDialog();
    expect(document.querySelector("tabwire-dialog")).not.toBeNull();
    tw.destroy();
    expect(socket.readyState).toBe(FakeSocket.CLOSED);
    expect(document.querySelector("tabwire-dialog")).toBeNull();
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.instances).toHaveLength(1);
  });

  it("keeps its live region in place and moves focus to the new view's main button", async () => {
    const tw = setup();
    const socket = await connected(tw);
    tw.openConnectDialog();
    const root = document.querySelector("tabwire-dialog")!.shadowRoot!;
    const live = root.querySelector('[role="status"]');
    expect(live?.textContent).toBe(defaultStrings.statusConnected);
    socket.receive(JSON.stringify({ type: "welcome", protocol: 1, relayVersion: 1, ok: false, reason: "in-use", connector: `${relay}/s/demo/mcp` }));
    await vi.advanceTimersByTimeAsync(0);
    expect(root.querySelector('[role="status"]')).toBe(live);
    expect(live?.textContent).toBe(defaultStrings.statusInUse);
    expect((root.activeElement as HTMLElement | null)?.textContent).toBe(defaultStrings.useHere);
    tw.destroy();
  });

  it("accepts schemas written as const", () => {
    const tw = setup();
    const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] } as const;
    tw.registerTool({ name: "get", description: "", inputSchema: schema, execute: () => "ok" });
    expect(tw.toolSpecs()[0]!.inputSchema).toEqual({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
    tw.destroy();
  });

  it("refuses a fixed relay it couldn't use", () => {
    expect(() => new Tabwire({ app: "demo", relay: "http://relay.example.com", autoConnect: false })).toThrow(/invalid relay/);
    expect(() => new Tabwire({ app: "demo", relay: "http://localhost:8787", autoConnect: false })).not.toThrow();
  });

  it("opens with focus on the main control, and takes relay addresses without a scheme", async () => {
    const tw = setup({ relay: "user", autoConnect: false });
    sessionStorage.removeItem("tabwire:relay");
    tw.openConnectDialog();
    const root = document.querySelector("tabwire-dialog")!.shadowRoot!;
    const input = root.querySelector("input")!;
    expect(input.type).toBe("text");
    expect(input.inputMode).toBe("url");
    expect(root.activeElement).toBe(input);
    tw.destroy();
  });

  it("links users without a relay to the setup guide, or to the app's own page", () => {
    const guideLink = (options: Partial<ConstructorParameters<typeof Tabwire>[0]>) => {
      sessionStorage.removeItem("tabwire:relay");
      const tw = setup({ relay: "user", autoConnect: false, ...options });
      tw.openConnectDialog();
      const link = document.querySelector("tabwire-dialog")!.shadowRoot!.querySelector("a");
      tw.destroy();
      return link && { href: link.href, text: link.textContent, target: link.target };
    };
    // Only a title the app set: document.title can hold the user's own data.
    document.title = "Inbox (3) - someone@example.com";
    expect(guideLink({})?.href).toBe("https://marcigo36.github.io/tabwire-mcp/setup");
    expect(guideLink({ title: "Recipe Box" })).toEqual({ href: "https://marcigo36.github.io/tabwire-mcp/setup?app=Recipe+Box", text: defaultStrings.relaySetup, target: "_blank" });
    expect(guideLink({ setupGuide: "https://recipes.example.com/help/ai" })?.href).toBe("https://recipes.example.com/help/ai");
    expect(guideLink({ setupGuide: false })).toBeNull();
  });

  it("offers another relay only when the user chose it", () => {
    const dialogText = (tw: Tabwire) => {
      tw.openConnectDialog();
      const text = document.querySelector("tabwire-dialog")!.shadowRoot!.textContent;
      tw.destroy();
      return text;
    };
    const fixed = dialogText(setup({ autoConnect: false })); // disconnected: the view with that footer
    expect(fixed).toContain(defaultStrings.statusDisconnected);
    expect(fixed).not.toContain(defaultStrings.changeRelay);
    sessionStorage.setItem("tabwire:relay", relay);
    const chosen = dialogText(new Tabwire({ app: "demo", relay: "user", storage: sessionStorage, autoConnect: false }));
    expect(chosen).toContain(defaultStrings.statusDisconnected);
    expect(chosen).toContain(defaultStrings.changeRelay);
  });
});

