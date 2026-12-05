/**
 * `@tabwire/page/mcp`: expose an MCP server built with the official SDK, as is.
 *
 * ```ts
 * const server = new McpServer({ name: "codex-magica", version: "1.0.0" });
 * server.registerTool("level_up", { description: "…", inputSchema: { id: z.string() } }, ({ id }) => levelUp(id));
 * await exposeMcpServer(tw, server); // the same server code also runs over stdio or HTTP
 * ```
 *
 * Tabwire connects an MCP client to the server in memory, registers its tools,
 * and serves its resources and prompts, following its list changes. Completions,
 * sampling, elicitation, logging and progress updates aren't carried.
 * Calls still go through Tabwire: each runs at most once, `beforeAgentCall` sees
 * it, and its time limit holds. The SDK is a peer dependency of this entry only.
 */
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Tool } from "@modelcontextprotocol/client";
import { MAX_CALL_TIMEOUT_MS, isRecord, type JsonObject, type JsonValue, type PromptSpec, type ResourceSpec, type ResourceTemplateSpec } from "./protocol.js";
import type { CallToolResult } from "./protocol.js";
import type { McpSource, Tabwire, ToolContext } from "./tabwire.js";
import { LIBRARY_VERSION } from "./version.js";

export interface ExposeOptions {
  /** Time limit for the server's tools, resource reads and prompts, in ms (default 20 s, at most 120 s). */
  timeoutMs?: number;
}

/** What `exposeMcpServer` needs from a server: `McpServer` and the low-level `Server` both fit. */
export interface ConnectableServer {
  connect(transport: InMemoryTransport): Promise<void>;
}

/** JSON-RPC's "method not found". */
const METHOD_NOT_FOUND = -32601;

/** The `_meta` key that carries Tabwire's call id to the server's handlers. */
export const CALL_ID_META_KEY = "io.tabwire/call-id";

/**
 * Exposes an MCP server through Tabwire. Resolves once its tools, resources and
 * prompts are registered; the returned function stops and disconnects it.
 */
export async function exposeMcpServer(tw: Tabwire, server: ConnectableServer, options: ExposeOptions = {}): Promise<() => Promise<void>> {
  // The page's hello waits until the server's tools are listed, connecting included.
  const release = tw.holdCatalog();
  try {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "tabwire", version: LIBRARY_VERSION });
    await client.connect(clientSide);
    return await exposeMcpClient(tw, client, options);
  } finally {
    release();
  }
}

/**
 * Like {@link exposeMcpServer}, for an MCP client already connected to a server
 * anywhere: in memory, over stdio, or over HTTP.
 *
 * Tabwire takes the client over: stopping closes it. When its connection closes
 * on its own (the server exited, the network dropped), the server's tools,
 * resources and prompts are removed at once, so the AI never sees tools that
 * can't work. There's no reconnect: connect a new client and call this again.
 * List changes are followed as 2025-era servers announce them (notifications);
 * on a 2026-era connection, where they come only on a subscription, they aren't.
 *
 * The page's hello waits (up to 5 s) for this call's first lists. A client that
 * takes long to connect (a stdio process starting up) is best connected before
 * the Tabwire connects: create it with `autoConnect: false`, then call
 * `tw.connect()` once this resolves. Its own list-changed handlers are replaced.
 */
export async function exposeMcpClient(tw: Tabwire, client: Client, options: ExposeOptions = {}): Promise<() => Promise<void>> {
  const release = tw.holdCatalog();
  try {
    return await mirror(tw, client, options);
  } finally {
    release();
  }
}

async function mirror(tw: Tabwire, client: Client, options: ExposeOptions): Promise<() => Promise<void>> {
  const removers = new Map<string, () => void>();
  let stopped = false;
  let source: McpSource | undefined;

  const request: McpSource["request"] = async (method, params, context) => {
    const requestOptions = { signal: context.signal, timeout: MAX_CALL_TIMEOUT_MS };
    // Only Tabwire's call id goes along: the AI client's own _meta (a progress token, say) means nothing here.
    const { _meta: _theirs, ...rest } = params;
    const withId = { ...rest, _meta: { [CALL_ID_META_KEY]: context.callId } };
    // Past the SDK's response cache: the AI should see the data as it is now.
    const result =
      method === "resources/read"
        ? await client.readResource(withId as never, { ...requestOptions, cacheMode: "bypass" })
        : await client.getPrompt(withId as never, requestOptions);
    return ownFields(result as unknown as JsonObject, ["ttlMs", "cacheScope"]);
  };

  // The server's result as it is: rebuilt from MCP's own fields, so Tabwire never mistakes it for app data.
  const callTool = (name: string) => async (args: JsonObject, context: ToolContext): Promise<CallToolResult> => {
    const result = await client.callTool(
      { name, arguments: args, _meta: { [CALL_ID_META_KEY]: context.callId } },
      { signal: context.signal, timeout: MAX_CALL_TIMEOUT_MS },
    );
    return {
      content: (Array.isArray(result.content) ? result.content : []) as CallToolResult["content"],
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent as CallToolResult["structuredContent"] } : {}),
      ...(isRecord(result._meta) ? { _meta: ownMeta(result._meta as JsonObject) } : {}),
      isError: result.isError === true,
    };
  };

  // The last lists read. A list that fails to read keeps its previous value: a server that
  // hiccups once mustn't make every tool or resource vanish until its next change.
  let last: { tools: Tool[]; resources: unknown[]; resourceTemplates: unknown[]; prompts: unknown[] } = { tools: [], resources: [], resourceTemplates: [], prompts: [] };

  /** Reads the server's lists and mirrors them: tools as Tabwire tools, the rest as its MCP source. */
  const sync = async () => {
    const capabilities = client.getServerCapabilities() ?? {};
    const list = async <T>(what: string, enabled: unknown, read: () => Promise<T[]>, previous: T[]): Promise<T[]> => {
      if (!enabled) return [];
      try {
        return await read();
      } catch (error) {
        // A server that doesn't implement this list (resource templates, often) has none.
        if (isRecord(error) && error.code === METHOD_NOT_FOUND) return [];
        if (!stopped) console.warn(`[tabwire] couldn't read the MCP server's ${what}; keeping the last list:`, error instanceof Error ? error.message : error);
        return previous;
      }
    };
    // Always fresh: the SDK may cache lists, and a sync runs because they changed.
    const fresh = { cacheMode: "refresh" as const };
    const [tools, resources, resourceTemplates, prompts] = await Promise.all([
      list("tools", capabilities.tools, async () => (await client.listTools(undefined, fresh)).tools, last.tools),
      list("resources", capabilities.resources, async () => (await client.listResources(undefined, fresh)).resources as unknown[], last.resources),
      list("resource templates", capabilities.resources, async () => (await client.listResourceTemplates(undefined, fresh)).resourceTemplates as unknown[], last.resourceTemplates),
      list("prompts", capabilities.prompts, async () => (await client.listPrompts(undefined, fresh)).prompts as unknown[], last.prompts),
    ]);
    if (stopped) return;
    last = { tools, resources, resourceTemplates, prompts };

    const current = new Set(tools.map((tool) => tool.name));
    for (const [name, remove] of removers) {
      if (current.has(name)) continue;
      remove();
      removers.delete(name);
    }
    for (const tool of tools) {
      try {
        removers.set(
          tool.name,
          tw.registerTool({
            name: tool.name,
            ...(tool.title ? { title: tool.title } : {}),
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
            ...(tool.annotations ? { annotations: tool.annotations } : {}),
            // MCP Apps link a tool to its UI through _meta; icons and execution belong to the tool too.
            ...(isRecord(tool._meta) ? { _meta: tool._meta as JsonObject } : {}),
            ...(Array.isArray(tool.icons) ? { icons: tool.icons as JsonValue[] } : {}),
            ...(isRecord(tool.execution) ? { execution: tool.execution as JsonObject } : {}),
            ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
            execute: callTool(tool.name),
          }),
        );
      } catch (error) {
        console.warn(`[tabwire] skipping the MCP server's tool "${tool.name}":`, error instanceof Error ? error.message : error);
      }
    }
    const instructions = client.getInstructions();
    source = {
      ...(instructions ? { instructions } : {}),
      resources: resources as unknown as ResourceSpec[],
      resourceTemplates: resourceTemplates as unknown as ResourceTemplateSpec[],
      prompts: prompts as unknown as PromptSpec[],
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      request,
    };
    tw.setMcpSource(source);
  };

  // List changes arrive as notifications; syncs run one at a time, and a burst becomes one more sync.
  let syncing: Promise<void> = sync();
  let again = false;
  const resync = () => {
    if (again) return;
    again = true;
    syncing = syncing.then(() => {
      again = false;
      return sync();
    });
  };
  client.setNotificationHandler("notifications/tools/list_changed", resync);
  client.setNotificationHandler("notifications/resources/list_changed", resync);
  client.setNotificationHandler("notifications/prompts/list_changed", resync);

  const withdraw = () => {
    if (stopped) return false;
    stopped = true;
    for (const remove of removers.values()) remove();
    removers.clear();
    // Only its own: another server exposed since keeps its lists.
    if (source) tw.releaseMcpSource(source);
    return true;
  };
  // The connection went away on its own: withdraw everything it offered.
  const previousOnClose = client.onclose;
  client.onclose = () => {
    withdraw();
    previousOnClose?.();
  };
  await syncing;

  return async () => {
    if (withdraw()) await client.close();
  };
}

/** A result's `_meta` without what belongs to the hop it came over (MCP's reserved io.modelcontextprotocol/ keys). */
function ownMeta(meta: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(meta).filter(([key]) => !key.startsWith("io.modelcontextprotocol/")));
}

/** A result without fields that describe the hop it came over (cache hints), and with its own `_meta` only. */
function ownFields(result: JsonObject, hopFields: string[]): JsonObject {
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(result)) {
    if (hopFields.includes(key)) continue;
    out[key] = key === "_meta" && isRecord(value) ? ownMeta(value as JsonObject) : value;
  }
  return out;
}
