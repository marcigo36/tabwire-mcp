import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { Tabwire, type TabwireStatus } from "@tabwire/page";
import { CALL_ID_META_KEY, exposeMcpClient, exposeMcpServer } from "@tabwire/page/mcp";
import { z } from "zod";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import WebSocket from "ws";
import { PAGE_ORIGIN, authorize, enroll } from "./helpers";

const base = inject("relayUrl");
const passphrase = inject("passphrase");

/** Node has no browser to set `Origin`; this stands in for the browser's WebSocket. */
class BrowserLikeWebSocket extends WebSocket {
  constructor(url: string | URL) {
    super(url, { origin: PAGE_ORIGIN });
  }
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

function waitFor(tw: Tabwire, status: TabwireStatus): Promise<void> {
  return new Promise((resolve) => {
    if (tw.getState().status === status) return resolve();
    const off = tw.subscribe((s) => {
      if (s.status === status) {
        off();
        resolve();
      }
    });
  });
}

const originalWebSocket = globalThis.WebSocket;
beforeAll(() => {
  (globalThis as { WebSocket: unknown }).WebSocket = BrowserLikeWebSocket;
});
afterAll(() => {
  globalThis.WebSocket = originalWebSocket;
});

describe("@tabwire/page against the relay", () => {
  it("lets an MCP client read and patch through the page", async () => {
    const app = "page-e2e";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    const characters = new Map([["c1", { id: "c1", name: "Ayla", level: 3, updatedAt: "v0" }]]);
    let n = 0;
    const tw = new Tabwire({ app, title: "Codex Test", storage });
    tw.registerTool({
      name: "get_character",
      description: "Read a character",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnlyHint: true },
      execute: ({ id }: { id: string }) => characters.get(id),
    });
    tw.registerTool({
      name: "update_character",
      description: "Rename a character",
      inputSchema: { type: "object", properties: { id: { type: "string" }, name: { type: "string", minLength: 1 } }, required: ["id", "name"] },
      execute: ({ id, name }: { id: string; name: string }) => {
        const saved = { ...characters.get(id)!, name, updatedAt: `v${++n}` };
        characters.set(id, saved);
        return saved;
      },
    });
    tw.registerTool({
      name: "level_up",
      description: "Level a character up",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      execute: ({ id }: { id: string }, { client }) => {
        const c = characters.get(id)!;
        characters.set(id, { ...c, level: c.level + 1, updatedAt: `v${++n}` });
        return { id, level: c.level + 1, by: client.name };
      },
    });

    await waitFor(tw, "connected");
    expect(tw.getState().connector).toBe(`${base}/s/${app}/mcp`);

    const client = new Client({ name: "page-e2e", version: "0.0.0" });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["get_character", "level_up", "update_character"]);

    const got = await client.callTool({ name: "get_character", arguments: { id: "c1" } });
    expect(got.structuredContent).toMatchObject({ name: "Ayla", updatedAt: "v0" });

    const updated = await client.callTool({
      name: "update_character",
      arguments: { id: "c1", name: "Ayla the Bold" },
    });
    expect(updated.isError).toBeFalsy();
    expect(characters.get("c1")?.name).toBe("Ayla the Bold");

    const leveled = await client.callTool({ name: "level_up", arguments: { id: "c1" } });
    expect(leveled.structuredContent).toEqual({ id: "c1", level: 4, by: "Integration test" });

    // Tools added later reach the relay's cache.
    tw.registerTool({ name: "ping_app", description: "Ping", execute: () => "pong" });
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("ping_app");
    expect((await client.callTool({ name: "ping_app", arguments: {} })).content).toEqual([{ type: "text", text: "pong" }]);

    // Forget this browser: the relay drops the enrollment and the page asks to enroll again.
    tw.forgetBrowser();
    expect(tw.getState().status).toBe("needs-enrollment");
    const again = new Tabwire({ app, storage });
    await new Promise((r) => setTimeout(r, 50));
    expect(again.getState().status).toBe("needs-enrollment");
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);
    const stale = new Tabwire({ app, storage });
    await waitFor(stale, "needs-enrollment");
    expect(stale.getState().notice).toBe("rejected");

    await client.close();
  });

  it("serves the page's own resources and instructions, without the MCP SDK", async () => {
    const app = "own-resources";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    const tw = new Tabwire({ app, title: "Codex", storage, instructions: "Characters have a level from 1 to 20." });
    tw.registerResource({ uri: "codex://format", name: "format", description: "The data format", mimeType: "text/markdown", read: () => "# Format" });
    const removeStats = tw.registerResource({ uri: "codex://stats", name: "stats", read: () => ({ characters: 3 }) });
    expect(() => tw.registerResource({ uri: "not a uri", name: "bad", read: () => "" })).toThrow(/invalid resource URI/);
    await waitFor(tw, "connected");

    const client = new Client({ name: "page-e2e", version: "0.0.0" });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));

    expect(client.getInstructions()).toContain("Characters have a level from 1 to 20.");
    expect((await client.listResources()).resources).toEqual([
      { uri: "codex://format", name: "format", description: "The data format", mimeType: "text/markdown" },
      { uri: "codex://stats", name: "stats" },
    ]);
    expect((await client.readResource({ uri: "codex://format" })).contents).toEqual([{ uri: "codex://format", mimeType: "text/markdown", text: "# Format" }]);
    expect((await client.readResource({ uri: "codex://stats" })).contents).toEqual([{ uri: "codex://stats", mimeType: "application/json", text: '{"characters":3}' }]);

    removeStats();
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(["codex://format"]);
    await expect(client.readResource({ uri: "codex://stats" })).rejects.toThrow(/not found/);

    tw.destroy();
    await client.close();
  });

  it("serves an MCP server's tools, resources and prompts as is", async () => {
    const app = "mcp-adapter";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    // An ordinary MCP server, written with the official SDK as it would be for stdio or HTTP.
    const notes = new Map([["1", "Ayla carries her father's sword."], ["2", "Bren fears deep water."]]);
    const callIds: unknown[] = [];
    const server = new McpServer({ name: "notes", version: "1.0.0" });
    server.registerTool("add_note", { description: "Add a note", inputSchema: { text: z.string() } }, async ({ text }, ctx) => {
      callIds.push(ctx.mcpReq._meta?.[CALL_ID_META_KEY]);
      const id = String(notes.size + 1);
      notes.set(id, text);
      return { content: [{ type: "text", text: `Added note ${id}.` }] };
    });
    server.registerResource(
      "note",
      new ResourceTemplate("note://{id}", {
        list: async () => ({ resources: [...notes.keys()].map((id) => ({ uri: `note://${id}`, name: `Note ${id}` })) }),
      }),
      { description: "One note" },
      async (uri, { id }) => {
        const text = notes.get(String(id));
        if (text === undefined) throw new Error(`No note ${String(id)}`);
        return { contents: [{ uri: uri.href, mimeType: "text/plain", text }] };
      },
    );
    server.registerPrompt("summarize", { description: "Summarize a note", argsSchema: { id: z.string() } }, ({ id }) => ({
      messages: [{ role: "user", content: { type: "text", text: `Summarize: ${notes.get(id) ?? ""}` } }],
    }));

    // Connected once the server's tools are in: a hello sent earlier would offer none yet.
    const tw = new Tabwire({ app, title: "Notes", storage, autoConnect: false });
    const stop = await exposeMcpServer(tw, server);
    void tw.connect();
    await waitFor(tw, "connected");

    const client = new Client({ name: "page-e2e", version: "0.0.0" });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));

    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["add_note"]);
    expect((await client.callTool({ name: "add_note", arguments: { text: "Cass owes Bren money." } })).content).toEqual([{ type: "text", text: "Added note 3." }]);
    expect(callIds).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)]); // the server sees Tabwire's call id

    expect((await client.listResourceTemplates()).resourceTemplates).toMatchObject([{ uriTemplate: "note://{id}", name: "note" }]);
    // The relay lists from its cache: a server whose data changed says so, as over any transport.
    server.sendResourceListChanged();
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(["note://1", "note://2", "note://3"]);
    expect((await client.readResource({ uri: "note://2" })).contents).toEqual([{ uri: "note://2", mimeType: "text/plain", text: "Bren fears deep water." }]);
    await expect(client.readResource({ uri: "note://9" })).rejects.toThrow(/No note 9/);

    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(["summarize"]);
    const prompt = await client.getPrompt({ name: "summarize", arguments: { id: "1" } });
    expect(prompt.messages[0]!.content).toEqual({ type: "text", text: "Summarize: Ayla carries her father's sword." });
    expect(client.getServerCapabilities()).not.toHaveProperty("completions"); // not carried

    // A tool the server adds later reaches the AI client.
    server.registerTool("count_notes", { description: "Count notes" }, async () => ({ content: [{ type: "text", text: String(notes.size) }] }));
    await new Promise((r) => setTimeout(r, 500));
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["add_note", "count_notes"]);
    expect((await client.callTool({ name: "count_notes", arguments: {} })).content).toEqual([{ type: "text", text: "3" }]);

    await stop();
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.listTools()).tools).toEqual([]);
    tw.destroy();
    await client.close();
  });

  it("exposes a server in another process through its client, and withdraws it when that process exits", async () => {
    const app = "mcp-home";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    const tw = new Tabwire({ app, title: "Home server", storage, autoConnect: false });
    const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("fixtures/home-server.mjs", import.meta.url))] });
    const home = new Client({ name: "bridge", version: "0.0.0" });
    await home.connect(transport);
    await exposeMcpClient(tw, home);
    void tw.connect();
    await waitFor(tw, "connected");

    const client = new Client({ name: "page-e2e", version: "0.0.0" });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));
    const greeted = await client.callTool({ name: "greet", arguments: { name: "Ayla" } });
    expect((greeted.content as { text: string }[])[0]!.text).toBe(`Hello Ayla, from process ${transport.pid}`);
    expect((await client.readResource({ uri: "home://status" })).contents).toEqual([{ uri: "home://status", mimeType: "text/plain", text: "All good" }]);

    // The server process goes away: its tools and resources are withdrawn rather than left to fail.
    process.kill(transport.pid!);
    await new Promise((r) => setTimeout(r, 1_000));
    expect((await client.listTools()).tools).toEqual([]);
    tw.destroy();
    await client.close();
  });

  it("keeps an MCP server's results, tool metadata and lists as they are", async () => {
    const app = "mcp-faithful";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    let listFails = false;
    const server = new McpServer({ name: "faithful", version: "1.0.0" }, { instructions: "Items are read-only on weekends." });
    server.registerTool("nothing", { description: "Returns no content" }, async () => ({ content: [] }));
    server.registerTool("refuse", { description: "Fails with an extra field" }, async () => ({ content: [{ type: "text", text: "No." }], isError: true, extra: 1 }) as never);
    server.registerTool("show_board", { description: "Has a UI", _meta: { ui: { resourceUri: "ui://board" } } } as never, async () => ({ content: [{ type: "text", text: "shown" }] }));
    server.registerResource(
      "item",
      new ResourceTemplate("item://{id}", {
        list: async () => {
          if (listFails) throw new Error("database down");
          return { resources: [{ uri: "item://1", name: "Item 1" }] };
        },
      }),
      {},
      async (uri) => ({ contents: [{ uri: uri.href, text: "one" }] }),
    );

    const tw = new Tabwire({ app, title: "Faithful", storage, autoConnect: false });
    tw.registerTool({ name: "ids", description: "Ids", outputSchema: { type: "array", items: { type: "string" } }, execute: () => ["a", "b"] });
    const stop = await exposeMcpServer(tw, server);
    void tw.connect();
    await waitFor(tw, "connected");
    const client = new Client({ name: "page-e2e", version: "0.0.0" });
    const token = await authorize(base, app, passphrase);
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/s/${app}/mcp`), { authProvider: { token: async () => token } }));

    // The server's own instructions follow the relay's.
    expect(client.getInstructions()).toContain("Items are read-only on weekends.");
    const nothing = await client.callTool({ name: "nothing", arguments: {} });
    expect(nothing.content).toEqual([]);
    expect(nothing.isError).toBeFalsy();
    const refused = await client.callTool({ name: "refuse", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(refused.content).toEqual([{ type: "text", text: "No." }]);
    expect((await client.listTools()).tools.find((t) => t.name === "show_board")?._meta).toEqual({ ui: { resourceUri: "ui://board" } });
    // A tool whose output schema is an array gets its array to the AI client.
    const ids = await client.callTool({ name: "ids", arguments: {} });
    expect(ids.isError).toBeFalsy();
    expect(JSON.stringify(ids.structuredContent)).toContain('["a","b"]');

    // A list that fails to read once keeps its last value instead of emptying.
    listFails = true;
    server.sendResourceListChanged();
    await new Promise((r) => setTimeout(r, 300));
    expect((await client.listResources()).resources.map((r) => r.uri)).toEqual(["item://1"]);

    await stop();
    tw.destroy();
    await client.close();
  });
});
