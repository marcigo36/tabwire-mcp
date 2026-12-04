import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exposeCollection } from "@tabwire/collections";
import { Tabwire, type TabwireStatus } from "@tabwire/page";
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

describe("@tabwire/page with @tabwire/collections against the relay", () => {
  it("lets an MCP client read, patch and undo through the page", async () => {
    const app = "page-e2e";
    const storage = new MemoryStorage();
    const { body } = await enroll(base, app, passphrase);
    storage.setItem("tabwire:relay", base);
    storage.setItem(`tabwire:token:${app}@${base}`, body.token!);

    const characters = new Map([["c1", { id: "c1", name: "Ayla", level: 3, updatedAt: "v0" }]]);
    let n = 0;
    const tw = new Tabwire({ app, title: "Codex Test", storage });
    exposeCollection(tw, {
      name: "character",
      schema: {
        type: "object",
        properties: { id: { type: "string" }, name: { type: "string" }, level: { type: "integer", minimum: 1 }, updatedAt: { type: "string" } },
        required: ["id", "name", "level"],
      },
      list: () => [...characters.values()].map(({ id, name }) => ({ id, name })),
      get: (id) => characters.get(id),
      version: (id) => characters.get(id)?.updatedAt,
      apply: (id, next) => {
        const saved = { ...next, updatedAt: `v${++n}` };
        characters.set(id, saved);
        return { ok: true, version: saved.updatedAt };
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
    expect(tools.map((t) => t.name).sort()).toEqual(["get_character", "level_up", "list_characters", "undo_last_change", "update_character"]);

    const got = await client.callTool({ name: "get_character", arguments: { id: "c1" } });
    expect(got.structuredContent).toMatchObject({ version: "v0", item: { name: "Ayla" } });

    const updated = await client.callTool({
      name: "update_character",
      arguments: { id: "c1", version: "v0", patch: [{ op: "replace", path: "/name", value: "Ayla the Bold" }] },
    });
    expect(updated.isError).toBeFalsy();
    expect(characters.get("c1")?.name).toBe("Ayla the Bold");

    const leveled = await client.callTool({ name: "level_up", arguments: { id: "c1" } });
    expect(leveled.structuredContent).toEqual({ id: "c1", level: 4, by: "Integration test" });

    // The level_up happened outside the helper, so undo must refuse rather than overwrite it.
    const undo = await client.callTool({ name: "undo_last_change", arguments: {} });
    expect(undo.isError).toBe(true);
    expect(characters.get("c1")?.level).toBe(4);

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
});
