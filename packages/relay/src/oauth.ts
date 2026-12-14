import {
  AuthorizationError,
  CimdFetchError,
  OAuthAuthorizationServer,
  OAuthError,
  OAuthResourceServer,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { secretsEqual } from "./crypto";
import { ownerOf, passphraseStamp, type Env, type GrantProps } from "./env";
import { checkOwnerKey, missingKey, ownerKeyFrom, ownerRefusal, refusedField } from "./owner";
import { codeField, escapeHtml, htmlPage, messagePage } from "./html";
import { formActionSource, hostOf, redirectTarget, type RedirectTarget } from "./redirects";
import { handleMcp } from "./mcp";

/** The one scope: use this app's tools. Requested first by clients, granted by the passphrase or a code. */
export const SCOPE = "tools";

export interface Tenant {
  issuer: string;
  resource: string;
  authServer: OAuthAuthorizationServer<Env>;
  resourceServer: OAuthResourceServer<Env, GrantProps>;
}

/** Tenants kept per isolate. Made-up app names create tenants too, so the cache is capped. */
const MAX_TENANTS = 50;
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
  if (cached) {
    // Most recently used last: the oldest is dropped first.
    tenants.delete(key);
    tenants.set(key, cached);
    return cached;
  }

  const issuer = `${origin}/s/${app}`;
  const resource = `${issuer}/mcp`;
  const authServer = new OAuthAuthorizationServer<Env>({
    issuer,
    resources: [resource],
    // A day, not the default hour: each refresh writes to KV, and the free plan allows 1,000 writes
    // a day. Revocation stays immediate: every request checks the passphrase stamp (validateToken).
    accessTokenTTL: 24 * 3600,
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [SCOPE],
    // Cursor signs in with cursor://… once it supports client metadata documents. The library would
    // refuse every app scheme; redirects.ts decides which ones are allowed (Cursor's exact address,
    // and what the owner adds).
    allowPrivateUseRedirectUris: true,
    // No cached copy of client metadata documents: storing one is a KV write anyone could trigger.
    clientIdMetadataDocumentFallback: false,
    // A grant from before the passphrase changed can't be refreshed: the client signs in again.
    tokenExchangeCallback: async ({ props, env }) => {
      // No passphrase at all is a broken deploy, not a revocation: invalid_grant would make the
      // library delete every grant for good.
      if (!env.OWNER_PASSPHRASE) {
        throw new OAuthError("temporarily_unavailable", { description: "The relay has no passphrase set. Run npx tabwire-relay deploy.", statusCode: 503 });
      }
      const current = await passphraseStamp(env);
      if (!(await secretsEqual((props as GrantProps).stamp ?? "", current))) {
        throw new OAuthError("invalid_grant", { description: "The relay's passphrase changed. Sign in again." });
      }
    },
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
  if (tenants.size > MAX_TENANTS) tenants.delete(tenants.keys().next().value!);
  return tenant;
}

/**
 * `GET|POST /s/<app>/authorize`: the consent page, gated by the owner passphrase
 * or a code from the CLI.
 *
 * Nothing is stored until the passphrase or code is right. Showing the page
 * writes no consent record: anyone can load it, and every KV write counts
 * against the free plan's daily 1,000. The form posts back to the same URL, so
 * the POST re-reads the request from the query, checks the passphrase or code,
 * and only then completes the authorization. They also stand in for a CSRF
 * token: a forged POST can't know them.
 */
export async function handleAuthorize(request: Request, env: Env, app: string, tenant: Tenant): Promise<Response> {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
  const oauth = tenant.authServer.getOAuthApi(env);
  const requestedRedirect = new URL(request.url).searchParams.get("redirect_uri") ?? "";
  try {
    const authRequest = await oauth.parseAuthRequest(request);
    const target = redirectTarget(authRequest.redirectUri, env.ALLOWED_REDIRECT_URIS);
    if (!target) return redirectNotAllowed(authRequest.redirectUri);

    const consentPage = async (error?: FieldError, status = 200) => {
      const details = await oauth.describeConsent(authRequest);
      return htmlPage({
        title: `Allow ${details.clientName}?`,
        body: consentBody(app, details, target, error),
        status,
        // Allowing sends the browser on to the client; the policy must let that redirect through.
        formAction: formActionSource(authRequest.redirectUri),
      });
    };
    if (request.method === "GET") return consentPage();

    const form = await request.formData();
    const { redirectUri, state, issuer } = authRequest;
    if (form.get("decision") !== "approve") {
      const denied = new AuthorizationError("access_denied", { description: "The relay owner denied access.", redirectUri, state, ...(issuer ? { issuer } : {}) });
      return denied.redirectTo ? Response.redirect(denied.redirectTo, 302) : messagePage("Denied", "You denied access. You can close this window.", 200);
    }

    const lost = form.get("lost") === "yes";
    const key = ownerKeyFrom(lost, form.get("passphrase"), form.get("code"));
    if (!key) return consentPage(missingKey(lost), 400);
    const check = await checkOwnerKey(ownerOf(env), key);
    if (!check.ok) {
      const { message, status } = ownerRefusal(check);
      // No passphrase set: no answer on the form would help.
      if (check.reason === "not-configured") return messagePage("Can't authorize", message, status);
      // The same form again, with the reason next to the field, as in the enrollment window.
      return consentPage({ message, field: refusedField(key) }, status);
    }

    const client = await oauth.lookupClient(authRequest.clientId);
    const props: GrantProps = { app, clientName: client?.clientName ?? authRequest.clientId, stamp: await passphraseStamp(env) };
    const { redirectTo } = await oauth.completeAuthorization({
      request: { ...authRequest, scope: [SCOPE] },
      userId: "owner",
      metadata: { app },
      scope: [SCOPE],
      props,
    });
    return Response.redirect(redirectTo, 302);
  } catch (error) {
    // The library builds error redirects to any address the client lists; follow only the ones we'd sign in to.
    if (error instanceof AuthorizationError && error.redirectTo && redirectTarget(requestedRedirect, env.ALLOWED_REDIRECT_URIS)) {
      return Response.redirect(error.redirectTo, 302);
    }
    if (error instanceof AuthorizationError) return messagePage("Can't authorize", error.description ?? "The request was invalid.");
    if (error instanceof CimdFetchError) return messagePage("Can't authorize", "This client could not be verified.");
    console.error("[authorize]", error);
    return messagePage("Something went wrong", "The relay couldn't finish this sign-in. Start it again from your AI app.", 500);
  }
}

function redirectNotAllowed(redirectUri: string): Response {
  return messagePage(
    "Client not allowed",
    `This relay signs in Claude, ChatGPT, VS Code and programs on this computer, but not ${hostOf(redirectUri)}. ` +
      `The relay owner can allow it by adding its redirect address to ALLOWED_REDIRECT_URIS.`,
    403,
  );
}

interface FieldError {
  message: string;
  field: "passphrase" | "code";
}

function consentBody(app: string, details: ConsentDescription, target: RedirectTarget, error?: FieldError): string {
  const passphraseError = error?.field === "passphrase" ? error.message : undefined;
  const codeError = error?.field === "code" ? error.message : undefined;
  const who = details.clientDomain
    ? `<dd>${escapeHtml(details.clientName)} <span class="muted">(${escapeHtml(details.clientDomain)})</span></dd>`
    : `<dd>${escapeHtml(details.clientName)} <span class="muted">(name not verified)</span></dd>`;
  // A link to this page can come from someone else, for their own Claude or ChatGPT account.
  const warning =
    target.kind === "local"
      ? "This sends access to a program on your computer. Continue only if you just started signing in from it, for example in Claude Code or Codex."
      : `Continue only if you just started adding ${escapeHtml(app)} in ${escapeHtml(target.name)} yourself. A link from someone else could connect their account instead.`;
  return `
<div>
  <h1>Allow ${escapeHtml(details.clientName)} to use ${escapeHtml(app)}?</h1>
  <p class="lead">Its calls go to the tab of ${escapeHtml(app)} that holds the connection.</p>
</div>
<dl class="facts">
  <dt>App</dt><dd>${escapeHtml(app)}</dd>
  <dt>Client</dt>${who}
  <dt>Access goes to</dt><dd>${escapeHtml(target.name)} <span class="muted">(${escapeHtml(details.redirectHost)})</span></dd>
</dl>
<p class="warn">${warning}</p>
<form method="post">
  <div class="field passphrase">
    <label for="passphrase">Owner passphrase</label>
    <input id="passphrase" name="passphrase" type="password" autocomplete="current-password"${codeError ? "" : " autofocus"}${passphraseError ? ' aria-invalid="true" aria-describedby="error"' : ""}>
    ${passphraseError ? `<p id="error" class="bad" role="alert">${escapeHtml(passphraseError)}</p>` : ""}
  </div>${codeField(codeError ? { checked: true, error: codeError } : {})}
  <div class="actions">
    <button class="primary" name="decision" value="approve">Allow</button>
    <button name="decision" value="deny">Deny</button>
  </div>
</form>`;
}
