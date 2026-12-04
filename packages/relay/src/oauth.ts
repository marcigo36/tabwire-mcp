import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthResourceServer,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { secretsEqual } from "./crypto";
import { hubFor, ownerOf, passphraseStamp, type Env, type GrantProps } from "./env";
import { passphraseRefusal } from "./owner";
import { escapeHtml, htmlPage, messagePage } from "./html";
import { formActionSource, hostOf, redirectTarget, type RedirectTarget } from "./redirects";
import { handleMcp } from "./mcp";

/** The one scope: use this app's tools. Requested first by clients, granted by the passphrase. */
export const SCOPE = "tools";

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
    // Cursor signs in with cursor://… The library would refuse every app scheme; redirects.ts
    // decides which ones are allowed (Cursor's exact address, and what the owner adds).
    allowPrivateUseRedirectUris: true,
    // No cached copy of client metadata documents: storing one is a KV write anyone could trigger.
    clientIdMetadataDocumentFallback: false,
  });
  const resourceServer = new OAuthResourceServer<Env, GrantProps>({
    resourceMetadata: {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      resource_name: `Tabwire: ${app}`,
    },
    requiredScopes: [SCOPE],
    // A token from before the passphrase changed is treated as invalid: the client is asked to sign in again.
    validateToken: (env) => async (res, token) => {
      if (!env.OWNER_PASSPHRASE) return null;
      const valid = await authServer.validateToken(res, token, env);
      return valid && (await secretsEqual(valid.props.stamp ?? "", await passphraseStamp(env))) ? valid : null;
    },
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
      const target = redirectTarget(authRequest.redirectUri, env.ALLOWED_REDIRECT_URIS);
      if (!target) return redirectNotAllowed(authRequest.redirectUri);
      const details = await oauth.describeConsent(authRequest);
      const origins = await hubFor(env, app).enrolledOrigins();
      const consent = await oauth.beginConsent(authRequest);
      return htmlPage({
        title: `Allow ${details.clientName}?`,
        body: consentBody(app, details, target, origins, consent.handle),
        headers: consent.headers,
        // Allowing sends the browser on to the client; the policy must let that redirect through.
        formAction: formActionSource(authRequest.redirectUri),
      });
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
        const { message, status } = passphraseRefusal(check);
        return messagePage("Not allowed", check.reason === "wrong" ? `${message} Go back and try again.` : message, status);
      }

      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      if (!redirectTarget(approved.request.redirectUri, env.ALLOWED_REDIRECT_URIS)) return redirectNotAllowed(approved.request.redirectUri);
      const client = await oauth.lookupClient(approved.request.clientId);
      const props: GrantProps = { app, clientName: client?.clientName ?? approved.request.clientId, stamp: await passphraseStamp(env) };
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

function redirectNotAllowed(redirectUri: string): Response {
  return messagePage(
    "Client not allowed",
    `This relay signs in Claude, ChatGPT, VS Code, Cursor and programs on this computer, but not ${hostOf(redirectUri)}. ` +
      `The relay owner can allow it by adding its redirect address to ALLOWED_REDIRECT_URIS.`,
    403,
  );
}

function consentBody(app: string, details: ConsentDescription, target: RedirectTarget, origins: string[], handle: string): string {
  const who = details.clientDomain
    ? `<dd>${escapeHtml(details.clientName)} <span class="muted">(${escapeHtml(details.clientDomain)})</span></dd>`
    : `<dd>${escapeHtml(details.clientName)} <span class="muted">(name not verified)</span></dd>`;
  const pages = origins.length
    ? origins.map((o) => `<dd>${escapeHtml(o)}</dd>`).join("")
    : `<dd class="warn">No browser is connected to this app yet. Use the app's Connect button first.</dd>`;
  return `
<h1>Allow ${escapeHtml(details.clientName)} to use ${escapeHtml(app)}?</h1>
<p>Calls go to whichever of the app's tabs below was active last.</p>
<dl class="card">
  <dt>App</dt><dd>${escapeHtml(app)}</dd>
  <dt>Connected pages</dt>${pages}
  <dt>Client</dt>${who}
  <dt>Access goes to</dt><dd>${escapeHtml(target.name)} <span class="muted">(${escapeHtml(details.redirectHost)})</span></dd>
</dl>
${target.kind === "local" ? `<p class="warn">This sends access to a program on your computer. Continue only if you just started signing in from it, for example in Claude Code or Cursor.</p>` : ""}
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
