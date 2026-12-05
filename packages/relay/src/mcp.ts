import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { ProtocolError, Server, createMcpHandler, type CallToolResult as McpCallToolResult, type Tool } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { RUN_WINDOW_MS, isRecord, type CallMethod, type CallingClient, type Catalog, type JsonObject, type ToolSpec } from "@tabwire/page/protocol";
import { hubFor, type Env, type GrantProps, type HubStub } from "./env";
import { RELAY_PACKAGE_VERSION } from "./version";
import { errorResult, tabWaitSeconds, type CallKeys } from "./hub";

const validator = new CfWorkerJsonSchemaValidator();

/**
 * `/s/<app>/mcp`, reached only with a valid token for this app's resource.
 * SDK v2 serves both the 2026-07-28 and the 2025-era protocol from one factory.
 */
export async function handleMcp(request: Request, env: Env, ctx: OAuthResourceContext<GrantProps>, app: string): Promise<Response> {
  // The audience check already binds the token to this app; this guards against a mis-wired route.
  if (ctx.props.app !== app) return new Response("Token is for another app", { status: 403 });

  const client = { id: ctx.auth.clientId ?? "unknown", name: ctx.props.clientName };
  // Access tokens read "<user>:<grant>:<secret>". The grant is one sign-in: every Claude account
  // shares Claude's client id, so cancels are keyed by grant, not by client.
  const grant = ctx.auth.token.split(":")[1] ?? ctx.auth.token;
  const hub = hubFor(env, app);
  // One look at the hub per request: the catalog doesn't change within one.
  const { title, catalog } = await hub.describe();
  const handler = createMcpHandler(() => buildServer(env, ctx, hub, app, client, grant, title ?? app, catalog), {
    onerror: (error) => console.error(`[mcp ${app}]`, error.message),
  });
  return handler.fetch(request, {
    authInfo: {
      token: ctx.auth.token,
      clientId: client.id,
      scopes: ctx.auth.scope,
      ...(ctx.auth.expiresAt !== undefined ? { expiresAt: ctx.auth.expiresAt } : {}),
    },
  });
}

/**
 * Names a call so its AI client can cancel it: the sign-in (grant) and the JSON-RPC request id.
 * Requests are served statelessly, so a 2025-era `notifications/cancelled` arrives on a POST of its own.
 */
function callKey(grant: string, requestId: unknown): string {
  return `${grant} ${JSON.stringify(requestId)}`;
}

function buildServer(env: Env, ctx: ExecutionContext, hub: HubStub, app: string, client: CallingClient, grant: string, title: string, catalog: Catalog): Server {
  const { tools } = catalog;
  // Resources and prompts are always declared, with empty lists when the page has none: a client
  // that saw them once must never get "method not found" because a list emptied (decided Dec 4).
  const server = new Server(
    { name: `tabwire-${app}`, version: RELAY_PACKAGE_VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions: instructionsFor(title, tabWaitSeconds(env)) + (catalog.instructions ? `\n\n${catalog.instructions}` : ""),
    },
  );

  // Lists are answered from the cache, so they stay stable while every tab is closed.
  server.setRequestHandler("tools/list", async () => ({ tools: tools.map(toMcpTool) }));

  // An AI client cancels a call in one of two ways: 2025-era clients send this notification,
  // 2026-era clients close the request (MCP counts a disconnect as a cancel). Either way, a call
  // that hasn't started in the tab never will.
  const cancel = (key: string) => ctx.waitUntil(hub.cancelCall(key).catch(() => {}));
  server.setNotificationHandler("notifications/cancelled", (notification) => {
    const requestId = notification.params?.requestId;
    if (requestId !== undefined) cancel(callKey(grant, requestId));
  });

  server.setRequestHandler("tools/call", async (request, handlerCtx) => {
    const { name } = request.params;
    const args: JsonObject = isRecord(request.params.arguments) ? (request.params.arguments as JsonObject) : {};
    const tool = tools.find((t) => t.name === name);
    if (!tool) {
      return errorResult(`Unknown tool "${name}". List the tools again.`) as McpCallToolResult;
    }

    let check: { valid: boolean; errorMessage?: string | undefined };
    try {
      check = validator.getValidator(tool.inputSchema)(args);
    } catch (error) {
      // Say why: a regex the validator rejects (a needless \- escape is invalid in unicode mode) looks fine elsewhere.
      const why = error instanceof Error ? error.message : String(error);
      return errorResult(`The relay can't check the arguments of "${name}" against its input schema: ${why}. Nothing ran.`) as McpCallToolResult;
    }
    if (!check.valid) {
      return errorResult(`Invalid arguments for ${name}: ${check.errorMessage}. Fix them and call again.`) as McpCallToolResult;
    }

    let result;
    try {
      result = await cancellable(handlerCtx.mcpReq, (keys) => hub.callTool(keys, name, args, client, app, JSON.stringify(tool.inputSchema)));
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      // The hub was reset mid-call (a deploy, say): whether the call ran is unknown.
      return errorResult(MAYBE_RAN) as McpCallToolResult;
    }
    return server.projectCallToolResult(result as McpCallToolResult, tool.outputSchema);
  });

  /** Runs a forwarded call under the key its client can cancel it by. */
  async function cancellable<T>(mcpReq: { id: unknown; signal: AbortSignal }, run: (keys: CallKeys) => Promise<T>): Promise<T> {
    // Cancelled before it got here: an abort listener added now would never fire.
    if (mcpReq.signal.aborted) throw new ProtocolError(INTERNAL_ERROR, "The call was cancelled before it started. Nothing was changed.");
    // The request's own key, for its client disconnecting: that cancels exactly this call. The shared
    // one is what a 2025-era notifications/cancelled names, from another request.
    const keys: CallKeys = { request: crypto.randomUUID(), shared: callKey(grant, mcpReq.id) };
    const onAbort = () => cancel(keys.request);
    mcpReq.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await run(keys);
    } catch (error) {
      if (!(error instanceof ProtocolError)) {
        // The hub failed mid-call (a reset, or the connection to it): stop the call if it's still there,
        // and answer only once a `run` it may have sent can no longer start.
        cancel(keys.request);
        await new Promise((resolve) => setTimeout(resolve, RUN_WINDOW_MS + 1_000));
      }
      throw error;
    } finally {
      mcpReq.signal.removeEventListener("abort", onAbort);
    }
  }

  /** Reads go to the tab like tool calls; a failure becomes a JSON-RPC error. Completions aren't carried (decided Dec 4). */
  const forward = (method: Exclude<CallMethod, "tools/call">) => async (request: { params?: unknown }, handlerCtx: { mcpReq: { id: unknown; signal: AbortSignal } }) => {
    const params = isRecord(request.params) ? (request.params as JsonObject) : {};
    let answer;
    try {
      answer = await cancellable(handlerCtx.mcpReq, (keys) => hub.request(keys, method, params, client, app));
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      throw new ProtocolError(INTERNAL_ERROR, MAYBE_RAN);
    }
    if (answer.error) throw new ProtocolError(answer.error.code, answer.error.message);
    return answer.result as never;
  };

  server.setRequestHandler("resources/list", async () => ({ resources: catalog.resources as never }));
  server.setRequestHandler("resources/templates/list", async () => ({ resourceTemplates: catalog.resourceTemplates as never }));
  server.setRequestHandler("resources/read", forward("resources/read"));
  server.setRequestHandler("prompts/list", async () => ({ prompts: catalog.prompts as never }));
  server.setRequestHandler("prompts/get", forward("prompts/get"));

  return server;
}

/** Sent once at initialization, so the AI can warn the user before the first call. */
export function instructionsFor(title: string, waitSeconds: number): string {
  return (
    `These tools act on ${title}, a web page open in the user's browser; each call runs in that tab and waits up to ${waitSeconds} s for it. ` +
    `Phones and tablets pause a page that's off screen. The first time you call these tools in a conversation, add one short note: ` +
    `if ${title} is open on a phone or tablet, switch to it and keep it on screen until you report back. ` +
    `Don't repeat the note unless a call says ${title} isn't open.`
  );
}

/** What the AI sees: everything but the page-only `timeoutMs`. */
export function toMcpTool(spec: ToolSpec): Tool {
  const tool: Tool = { name: spec.name, description: spec.description, inputSchema: spec.inputSchema as Tool["inputSchema"] };
  if (spec.title) tool.title = spec.title;
  if (spec.outputSchema) tool.outputSchema = spec.outputSchema as Tool["outputSchema"];
  if (spec.annotations) tool.annotations = spec.annotations;
  // MCP Apps link a tool to its UI through _meta; icons and execution are part of the tool too.
  if (spec._meta) tool._meta = spec._meta as Tool["_meta"];
  if (spec.icons) tool.icons = spec.icons as Tool["icons"];
  if (spec.execution) tool.execution = spec.execution as Tool["execution"];
  return tool;
}

/** JSON-RPC's internal error. */
const INTERNAL_ERROR = -32603;
const MAYBE_RAN = "The relay lost track of this call while it was under way. It may or may not have taken effect; read the data again before retrying.";
