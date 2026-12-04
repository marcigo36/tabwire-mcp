import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { hubFor, ownerOf, type Env, type GrantProps } from "./env";
import { escapeHtml, htmlPage, messagePage } from "./html";
import { handleMcp } from "./mcp";

/** The one scope: use this app's tools. Requested first by clients, granted by the passphrase. */
export const SCOPE = "tools";

/** Claude's hosted OAuth callbacks (claude.ai and claude.com). Loopback redirects are allowed separately. */
const CLAUDE_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

export interface Tenant {
  issuer: string;
  resource: string;
  authServer: OAuthAuthorizationServer<Env>;
  resourceServer: OAuthResourceServer<Env, GrantProps>;
}

const tenants = new Map<string, Tenant>();

/**
 * Each app is its own small authorization server (spec: "One issuer per app"):
 * issuer `<origin>/s/<app>`, resource `<origin>/s/<app>/mcp`. The library fixes
 * its resource list at construction and apps appear at runtime, so tenants are
 * built on first use and cached per isolate. All share the OAUTH_KV namespace.
 */
export function tenantFor(origin: string, app: string): Tenant {
  const key = `${origin} ${app}`;
  const cached = tenants.get(key);
  if (cached) return cached;

  const issuer = `${origin}/s/${app}`;
  const resource = `${issuer}/mcp`;
  const authServer = new OAuthAuthorizationServer<Env>({
    issuer,
    resources: [resource],
    clientRegistrationEndpoint: `${issuer}/register`,
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
  });
  const resourceServer = new OAuthResourceServer<Env, GrantProps>({
    resourceMetadata: {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      resource_name: `Tabwire: ${app}`,
    },
    requiredScopes: [SCOPE],
    validateToken: (env) => (res, token) => authServer.validateToken(res, token, env),
    handler: { fetch: (request, env, ctx) => handleMcp(request, env, ctx, app) },
  });
  const tenant = { issuer, resource, authServer, resourceServer };
  tenants.set(key, tenant);
  return tenant;
}

/** `GET|POST /s/<app>/authorize`: the consent page, gated by the owner passphrase. */
export async function handleAuthorize(request: Request, env: Env, app: string, tenant: Tenant): Promise<Response> {
  const oauth = tenant.authServer.getOAuthApi(env);
  try {
    if (request.method === "GET") {
      const authRequest = await oauth.parseAuthRequest(request);
      if (!isAllowedRedirect(authRequest.redirectUri, env)) return redirectNotAllowed(authRequest.redirectUri);
      const details = await oauth.describeConsent(authRequest);
      const origins = await hubFor(env, app).enrolledOrigins();
      const consent = await oauth.beginConsent(authRequest);
      return htmlPage({ title: `Allow ${details.clientName}?`, body: consentBody(app, details, origins, consent.handle), headers: consent.headers });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }

      // Check the passphrase before touching the handle, so a typo can be retried with Back.
      const check = await ownerOf(env).checkPassphrase(String(form.get("passphrase") ?? ""));
      if (!check.ok) {
        const message =
          check.reason === "wrong"
            ? "That passphrase isn't right. Go back and try again."
            : check.reason === "locked"
              ? `Too many wrong passphrases. Try again in ${Math.ceil(check.retryAfterSec / 60)} min.`
              : "This relay has no owner passphrase yet. Run the setup script again.";
        return messagePage("Not allowed", message, check.reason === "locked" ? 429 : 401);
      }

      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      if (!isAllowedRedirect(approved.request.redirectUri, env)) return redirectNotAllowed(approved.request.redirectUri);
      const client = await oauth.lookupClient(approved.request.clientId);
      const props: GrantProps = { app, clientName: client?.clientName ?? approved.request.clientId };
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: { app },
        scope: approved.request.scope,
        props,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }

    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return messagePage("Can't authorize", error.description ?? "The request was invalid.");
    if (error instanceof CimdFetchError) return messagePage("Can't authorize", "This client could not be verified.");
    throw error;
  }
}

/**
 * Only Claude's callbacks, loopback redirects (Claude Code and other local
 * clients) and any the operator adds. Stops a self-registered client from
 * phishing the passphrase into sending tokens elsewhere.
 */
export function isAllowedRedirect(redirectUri: string, env: Env): boolean {
  if (CLAUDE_REDIRECTS.includes(redirectUri)) return true;
  const extra = (env.ALLOWED_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (extra.includes(redirectUri)) return true;
  try {
    const u = new URL(redirectUri);
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

function redirectNotAllowed(redirectUri: string): Response {
  let host = redirectUri;
  try {
    host = new URL(redirectUri).host;
  } catch {
    // show it as given
  }
  return messagePage(
    "Client not allowed",
    `This relay only signs in Claude and apps on this computer, not ${host}. The relay owner can allow more in ALLOWED_REDIRECT_URIS.`,
    403,
  );
}

function consentBody(app: string, details: ConsentDescription, origins: string[], handle: string): string {
  const who = details.clientDomain
    ? `<dd>${escapeHtml(details.clientName)} <span class="muted">(${escapeHtml(details.clientDomain)})</span></dd>`
    : `<dd>${escapeHtml(details.clientName)} <span class="muted">(name not verified)</span></dd>`;
  const pages = origins.length
    ? origins.map((o) => `<dd>${escapeHtml(o)}</dd>`).join("")
    : `<dd class="warn">No browser is connected to this app yet. Use the app's Connect button first.</dd>`;
  return `
<h1>Allow Claude to use ${escapeHtml(app)}?</h1>
<p>Calls go to whichever of the app's tabs below was active last.</p>
<dl class="card">
  <dt>App</dt><dd>${escapeHtml(app)}</dd>
  <dt>Connected pages</dt>${pages}
  <dt>Client</dt>${who}
  <dt>Access goes to</dt><dd>${escapeHtml(details.redirectHost)}</dd>
</dl>
${details.redirectIsLoopback ? `<p class="warn">This sends access to a program on your computer. Continue only if you just started signing in from it, for example in Claude Code.</p>` : ""}
<form method="post">
  <input type="hidden" name="handle" value="${escapeHtml(handle)}">
  <label for="passphrase">Owner passphrase</label>
  <input id="passphrase" name="passphrase" type="password" autocomplete="current-password" autofocus>
  <div class="actions">
    <button class="primary" name="decision" value="approve">Allow</button>
    <button name="decision" value="deny" formnovalidate>Deny</button>
  </div>
</form>`;
}
