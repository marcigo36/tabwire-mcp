import { PROTOCOL_VERSION, isValidAppId, type RelayInfo } from "@tabwire/page/protocol";
import { handleEnroll } from "./enroll";
import { RELAY_VERSION, hubFor, ownerOf, withOAuthKv, type Env } from "./env";
import { escapeHtml, htmlPage } from "./html";
import { handleAuthorize, tenantFor } from "./oauth";

export { AppHub } from "./hub";
export { Owner } from "./owner";

const APP_PATH = /^\/s\/([^/]+)(\/.*)?$/;
const PROTECTED_RESOURCE_WELL_KNOWN = /^\/\.well-known\/oauth-protected-resource\/s\/([^/]+)\/mcp$/;
const AUTH_SERVER_WELL_KNOWN = /^\/\.well-known\/oauth-authorization-server\/s\/([^/]+)$/;

export default {
  async fetch(request: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = withOAuthKv(rawEnv);
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/v1/info") return info(request);
    if (path === "/v1/page") return pageSocket(request, env, url);
    if (path === "/enroll") return handleEnroll(request, env);
    if (path === "/" || path === "") return home(url);

    // RFC 9728 / RFC 8414 discovery for one app's resource and issuer.
    const prm = PROTECTED_RESOURCE_WELL_KNOWN.exec(path);
    if (prm?.[1] && isValidAppId(prm[1])) return tenantFor(url.origin, prm[1]).resourceServer.fetch(request, env, ctx);
    const asm = AUTH_SERVER_WELL_KNOWN.exec(path);
    if (asm?.[1] && isValidAppId(asm[1])) return tenantFor(url.origin, asm[1]).authServer.fetch(request, env, ctx);

    const match = APP_PATH.exec(path);
    if (match?.[1] && isValidAppId(match[1])) {
      const app = match[1];
      const rest = match[2] ?? "/";
      const tenant = tenantFor(url.origin, app);
      if (rest === "/mcp" || rest.startsWith("/mcp/")) return tenant.resourceServer.fetch(request, env, ctx);
      if (rest === "/authorize") return handleAuthorize(request, env, app, tenant);
      if (rest === "/register" && request.method === "POST") {
        // Read first: the library would store up to 1 MiB per client for 90 days, filling KV's free 1 GB.
        const body = await readUpTo(request, MAX_REGISTRATION_BYTES);
        if (body === undefined) return registrationTooLarge();
        if (!(await ownerOf(env).allowRegistration())) return registrationsUsedUp();
        return tenant.authServer.fetch(new Request(request, { body }), env, ctx);
      }
      // The token endpoint (codes, refreshes, revocations) and discovery.
      return tenant.authServer.fetch(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** A client registration is a few hundred bytes; real ones stay far below this. */
const MAX_REGISTRATION_BYTES = 16 * 1024;

/** The request body, or undefined when it's longer than `max` bytes. */
async function readUpTo(request: Request, max: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("Content-Length") ?? 0) > max) return undefined;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

function registrationTooLarge(): Response {
  return Response.json(
    { error: "invalid_client_metadata", error_description: `Client metadata must be under ${MAX_REGISTRATION_BYTES / 1024} KB.` },
    { status: 413, headers: { "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
  );
}

/** RFC 7591 error for a registration refused by the daily cap. Browser-based clients can read it (CORS). */
function registrationsUsedUp(): Response {
  return Response.json(
    { error: "invalid_client_metadata", error_description: "This relay has registered as many new AI clients as it allows today. Try again tomorrow." },
    { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "3600", "Access-Control-Allow-Origin": "*" } },
  );
}

function info(request: Request): Response {
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET", "Cache-Control": "no-store" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const body: RelayInfo = { name: "tabwire-relay", relayVersion: RELAY_VERSION, protocols: [PROTOCOL_VERSION] };
  return Response.json(body, { headers: cors });
}

async function pageSocket(request: Request, env: Env, url: URL): Promise<Response> {
  const app = url.searchParams.get("app") ?? "";
  if (!isValidAppId(app)) return new Response("Invalid app id", { status: 400 });
  if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket upgrade", { status: 426 });

  const headers = new Headers(request.headers);
  headers.set("X-Tabwire-Connector", `${url.origin}/s/${app}/mcp`);
  return hubFor(env, app).fetch(new Request(request, { headers }));
}

function home(url: URL): Response {
  return htmlPage({
    title: "Tabwire relay",
    body: `<h1>Your Tabwire relay is running</h1>
<p>Paste this address into an app's connect dialog:</p>
<p class="card"><strong>${escapeHtml(url.origin)}</strong></p>
<p class="muted">Relay version ${RELAY_VERSION}. This relay passes tool calls between your AI apps and your open app tabs, and never stores what they contain.</p>`,
  });
}
