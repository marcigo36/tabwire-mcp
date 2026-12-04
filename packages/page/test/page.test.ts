import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("treats app data with a content field as data, not as a finished result", () => {
    const note = { id: "n1", content: [{ type: "paragraph", text: "hi" }] };
    expect(toCallToolResult(note, defaultStrings).structuredContent).toEqual(note);
    expect(toCallToolResult({ content: ["not a block"] }, defaultStrings).structuredContent).toEqual({ content: ["not a block"] });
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
    const seen: { tool: string; readOnly: boolean }[] = [];
    let ran = 0;
    const tw = setup({
      beforeAgentCall: ({ tool, readOnly }) => {
        seen.push({ tool, readOnly });
        if (!readOnly) throw new Error("The user is editing. Try again in a minute.");
      },
    });
    tw.registerTool({ name: "read", description: "", annotations: { readOnlyHint: true }, execute: () => "data" });
    tw.registerTool({ name: "write", description: "", execute: () => void ran++ });
    const socket = await connected(tw);
    const client = { id: "c", name: "Claude" };
    socket.receive(JSON.stringify({ type: "call", id: "1", name: "read", arguments: {}, client, timeoutMs: 20_000 }));
    socket.receive(JSON.stringify({ type: "call", id: "2", name: "write", arguments: {}, client, timeoutMs: 20_000 }));
    await vi.advanceTimersByTimeAsync(0);

    expect(seen).toEqual([{ tool: "read", readOnly: true }, { tool: "write", readOnly: false }]);
    expect(ran).toBe(0);
    const results = socket.sent.filter((m) => m.includes('"result"')).map((m) => JSON.parse(m));
    expect(results.find((r) => r.id === "1").result.content[0].text).toBe("data");
    const refused = results.find((r) => r.id === "2").result;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe("The app didn't run this call: The user is editing. Try again in a minute.");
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

  it("doesn't offer another relay when the app fixes its relay", async () => {
    const tw = setup();
    await connected(tw);
    tw.openConnectDialog();
    const text = document.querySelector("tabwire-dialog")!.shadowRoot!.textContent;
    expect(text).toContain(defaultStrings.statusConnected);
    expect(text).not.toContain(defaultStrings.changeRelay);
    tw.destroy();
  });
});

