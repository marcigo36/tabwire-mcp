import type { OAuthResourceContext } from "@cloudflare/workers-oauth-provider";
import { Server, createMcpHandler, type CallToolResult as McpCallToolResult, type Tool } from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import { isRecord, type CallingClient, type JsonObject, type ToolSpec } from "@tabwire/page/protocol";
import { hubFor, type Env, type GrantProps, type HubStub } from "./env";
import { RELAY_PACKAGE_VERSION } from "./version";
import { errorResult, tabWaitSeconds } from "./hub";

const validator = new CfWorkerJsonSchemaValidator();

/**
 * `/s/<app>/mcp`, reached only with a valid token for this app's resource.
 * SDK v2 serves both the 2026-07-28 and the 2025-era protocol from one factory.
 */
export async function handleMcp(request: Request, env: Env, ctx: OAuthResourceContext<GrantProps>, app: string): Promise<Response> {
  // The audience check already binds the token to this app; this guards against a mis-wired route.
  if (ctx.props.app !== app) return new Response("Token is for another app", { status: 403 });

  const client = { id: ctx.auth.clientId ?? "unknown", name: ctx.props.clientName };
  const hub = hubFor(env, app);
  // One look at the hub per request: the tool list doesn't change within one.
  const { title, tools } = await hub.describe();
  const handler = createMcpHandler(() => buildServer(env, hub, app, client, title ?? app, tools), {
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

function buildServer(env: Env, hub: HubStub, app: string, client: CallingClient, title: string, tools: ToolSpec[]): Server {
  const server = new Server(
    { name: `tabwire-${app}`, version: RELAY_PACKAGE_VERSION },
    { capabilities: { tools: {} }, instructions: instructionsFor(title, tabWaitSeconds(env)) },
  );

  // Answered from the cache, so the list stays stable while every tab is closed.
  server.setRequestHandler("tools/list", async () => ({ tools: tools.map(toMcpTool) }));

  server.setRequestHandler("tools/call", async (request) => {
    const { name } = request.params;
    const args: JsonObject = isRecord(request.params.arguments) ? (request.params.arguments as JsonObject) : {};
    const tool = tools.find((t) => t.name === name);
    if (!tool) {
      return errorResult(`Unknown tool "${name}". List the tools again.`) as McpCallToolResult;
    }

    const check = validator.getValidator(tool.inputSchema)(args);
    if (!check.valid) {
      return errorResult(`Invalid arguments for ${name}: ${check.errorMessage}. Fix them and call again.`) as McpCallToolResult;
    }

    const result = await hub.callTool(name, args, client, app);
    return server.projectCallToolResult(result as McpCallToolResult, tool.outputSchema);
  });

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
  return tool;
}
