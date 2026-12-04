import { isRecord, isValidAppId } from "@tabwire/page/protocol";
import { hubFor, ownerOf, type Env } from "./env";
import { escapeHtml, htmlPage, messagePage, newNonce, scriptJson } from "./html";
import type { PassphraseCheck } from "./owner";

/**
 * Browser enrollment (spec: "Enrolling a browser"). The page opens
 * `GET /enroll?app=…` in a popup; the popup learns the page's origin from a
 * postMessage handshake, where the browser vouches for `event.origin`; the
 * owner types the passphrase; the token goes back by postMessage to exactly
 * that origin, and the relay only accepts it on sockets whose `Origin` matches.
 */
export async function handleEnroll(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET") return enrollPage(url.searchParams.get("app") ?? "");
  if (request.method === "POST") return enrollSubmit(request, env, url);
  return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
}

function enrollPage(app: string): Response {
  if (!isValidAppId(app)) return messagePage("Unknown app", "This link is missing a valid app id.");
  const nonce = newNonce();
  const body = `
<h1>Connect this browser</h1>
<p>A page wants to let Claude use its tools through your relay.</p>
<dl class="card">
  <dt>App</dt><dd>${escapeHtml(app)}</dd>
  <dt>Page</dt><dd id="origin" class="muted">waiting for the page…</dd>
</dl>
<p id="insecure" class="warn" hidden>This page doesn't use HTTPS. Continue only if it runs on your own computer.</p>
<p id="no-opener" class="bad" hidden>Open this window from the app's Connect button.</p>
<form id="form">
  <label for="passphrase">Owner passphrase</label>
  <input id="passphrase" type="password" autocomplete="current-password" required disabled>
  <p id="error" class="bad" role="alert" hidden></p>
  <div class="actions">
    <button id="connect" class="primary" type="submit" disabled>Connect</button>
    <button id="cancel" type="button">Cancel</button>
  </div>
</form>
<p class="muted">Only enter your passphrase if you recognise the page above.</p>`;

  const script = `
const app = ${scriptJson(app)};
const $ = (id) => document.getElementById(id);
const opener = window.opener;
let origin = null;

function fail(message) { $("error").textContent = message; $("error").hidden = false; }

if (!opener) {
  $("no-opener").hidden = false;
} else {
  window.addEventListener("message", (event) => {
    if (event.source !== opener || origin) return;
    const data = event.data;
    if (!data || data.type !== "tabwire:enroll-hello" || data.app !== app) return;
    origin = event.origin;
    $("origin").textContent = origin;
    $("origin").classList.remove("muted");
    const u = new URL(origin);
    if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) $("insecure").hidden = false;
    $("passphrase").disabled = false;
    $("connect").disabled = false;
    $("passphrase").focus();
  });
  opener.postMessage({ type: "tabwire:enroll-ready" }, "*");
}

$("cancel").addEventListener("click", () => {
  if (opener && origin) opener.postMessage({ type: "tabwire:enroll-cancelled", app }, origin);
  window.close();
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!origin) return;
  $("connect").disabled = true;
  $("error").hidden = true;
  try {
    const response = await fetch("/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app, origin, passphrase: $("passphrase").value }),
    });
    const data = await response.json();
    if (!response.ok) { fail(data.error || "Something went wrong."); $("connect").disabled = false; return; }
    opener.postMessage({ type: "tabwire:enrolled", app, token: data.token }, origin);
    document.querySelector("main").innerHTML = "<h1>Connected</h1><p>You can close this window.</p>";
    setTimeout(() => window.close(), 600);
  } catch {
    fail("The relay didn't answer. Check your connection and try again.");
    $("connect").disabled = false;
  }
});`;
  return htmlPage({ title: `Connect ${app}`, body, nonce, script });
}

async function enrollSubmit(request: Request, env: Env, url: URL): Promise<Response> {
  // Only the popup, served from this origin, may post here.
  if (request.headers.get("Origin") !== url.origin) return jsonError("Forbidden", 403);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonError("Expected JSON", 400);
  }
  if (!isRecord(body)) return jsonError("Expected JSON", 400);
  const { app, origin, passphrase } = body;
  if (typeof app !== "string" || !isValidAppId(app)) return jsonError("Invalid app id", 400);
  if (typeof origin !== "string" || !isWebOrigin(origin)) return jsonError("Invalid page origin", 400);
  if (typeof passphrase !== "string" || !passphrase) return jsonError("Enter the passphrase", 400);

  const check = await ownerOf(env).checkPassphrase(passphrase);
  if (!check.ok) return passphraseError(check);

  const token = await hubFor(env, app).enroll(origin, describeAgent(request));
  await ownerOf(env).registerApp(app);
  return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
}

export function passphraseError(check: Exclude<PassphraseCheck, { ok: true }>): Response {
  switch (check.reason) {
    case "wrong":
      return jsonError("That passphrase isn't right.", 401);
    case "locked":
      return jsonError(`Too many wrong passphrases. Try again in ${Math.ceil(check.retryAfterSec / 60)} min.`, 429);
    case "not-configured":
      return jsonError("This relay has no owner passphrase yet. Run the setup script again.", 503);
  }
}

/** A serialized web origin: scheme://host[:port], nothing else. */
export function isWebOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "https:" || u.protocol === "http:") && u.origin === value;
  } catch {
    return false;
  }
}

function describeAgent(request: Request): string {
  const ua = request.headers.get("User-Agent") ?? "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPad|iPhone/.test(ua) ? "iOS" : /Mac OS X/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

function jsonError(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });
}
