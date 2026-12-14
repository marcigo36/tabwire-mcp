import { LOOPBACK_HOSTS, isRecord, isValidAppId } from "@tabwire/page/protocol";
import { hubFor, ownerOf, type Env } from "./env";
import { codeField, escapeHtml, htmlPage, messagePage, newNonce, scriptJson } from "./html";
import { checkOwnerKey, missingKey, ownerKeyFrom, ownerRefusal, refusedField } from "./owner";

/**
 * Browser enrollment (spec: "Enrolling a browser"). The page opens
 * `GET /enroll?app=…` in a popup; the popup learns the page's origin from a
 * postMessage handshake, where the browser vouches for `event.origin`; the
 * owner types the passphrase, or a code from the CLI; the token goes back by
 * postMessage to exactly that origin, and the relay only accepts it on sockets
 * whose `Origin` matches.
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
<div>
  <h1>Connect this browser</h1>
  <p class="lead">A site wants your AI apps to use it through your relay.</p>
</div>
<dl class="facts">
  <dt>App</dt><dd>${escapeHtml(app)}</dd>
  <dt>Asked by</dt><dd id="origin"><span class="muted">waiting for the page…</span></dd>
</dl>
<p id="insecure" class="warn" hidden>This page doesn't use HTTPS. Continue only if it runs on your own computer.</p>
<p id="no-opener" class="bad" hidden>Open this window from the app's Connect button.</p>
<form id="form">
  <div class="field passphrase">
    <label for="passphrase">Owner passphrase</label>
    <input id="passphrase" type="password" autocomplete="current-password" aria-describedby="origin" disabled>
    <p id="error" class="bad" role="alert" hidden></p>
  </div>${codeField({ disabled: true })}
  <div class="actions">
    <button id="connect" class="primary" type="submit" disabled>Connect</button>
    <button id="cancel" type="button">Cancel</button>
  </div>
</form>
<p class="footnote">Only enter your passphrase or a code if you recognise the site next to Asked by.</p>`;

  const script = `
const app = ${scriptJson(app)};
const loopback = ${scriptJson(LOOPBACK_HOSTS)};
const $ = (id) => document.getElementById(id);
const opener = window.opener;
let origin = null;

// An error the relay didn't tie to a field (it didn't answer, say) goes under the field that's showing.
// Setting the box from here fires no change event, so the error stays.
function fail(message, field = $("lost").checked ? "code" : "passphrase") {
  const code = field === "code";
  $("lost").checked = code;
  const error = $(code ? "code-error" : "error");
  error.textContent = message;
  error.hidden = false;
  const input = $(code ? "code" : "passphrase");
  input.setAttribute("aria-invalid", "true");
  input.setAttribute("aria-describedby", described[input.id] + " " + error.id);
  input.focus();
}
// What each field is described by when there's no error.
const described = { passphrase: "origin", code: "code-help" };
function clearErrors() {
  for (const id of ["error", "code-error"]) $(id).hidden = true;
  for (const id of ["passphrase", "code"]) {
    $(id).removeAttribute("aria-invalid");
    $(id).setAttribute("aria-describedby", described[id]);
  }
}
// Focus stays on the box, so Space can untick it again.
$("lost").addEventListener("change", clearErrors);

if (!opener) {
  $("no-opener").hidden = false;
  $("origin").textContent = "no page";
} else {
  window.addEventListener("message", (event) => {
    if (event.source !== opener || origin) return;
    const data = event.data;
    if (!data || data.type !== "tabwire:enroll-hello" || data.app !== app) return;
    origin = event.origin;
    $("origin").textContent = origin;
    const u = new URL(origin);
    if (u.protocol !== "https:" && !loopback.includes(u.hostname)) $("insecure").hidden = false;
    $("passphrase").disabled = false;
    $("lost").disabled = false;
    $("code").disabled = false;
    $("connect").disabled = false;
    // A browser may bring the box back ticked after a reload.
    $($("lost").checked ? "code" : "passphrase").focus();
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
  clearErrors();
  // The box decides what's sent: the passphrase field is hidden while it's ticked.
  const useCode = $("lost").checked;
  const code = $("code").value.trim();
  const passphrase = $("passphrase").value;
  if (useCode ? !code : !passphrase) return fail(useCode ? "Enter the code." : "Enter your passphrase.", useCode ? "code" : "passphrase");
  $("connect").disabled = true;
  try {
    const response = await fetch("/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(useCode ? { app, origin, lost: true, code } : { app, origin, passphrase }),
    });
    const data = await response.json();
    if (!response.ok) { fail(data.error || "Something went wrong.", data.field); $("connect").disabled = false; return; }
    opener.postMessage({ type: "tabwire:enrolled", app, token: data.token }, origin);
    $("mark").classList.add("on");
    $("content").innerHTML = '<div><h1>Connected</h1><p class="lead">You can close this window.</p></div>';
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
  const { app, origin } = body;
  if (typeof app !== "string" || !isValidAppId(app)) return jsonError("Invalid app id", 400);
  if (typeof origin !== "string" || !isWebOrigin(origin)) return jsonError("Invalid page origin", 400);
  const lost = body.lost === true;
  const key = ownerKeyFrom(lost, body.passphrase, body.code);
  if (!key) {
    const { message, field } = missingKey(lost);
    return jsonError(message, 400, field);
  }

  const check = await checkOwnerKey(ownerOf(env), key);
  if (!check.ok) {
    const { message, status } = ownerRefusal(check);
    return jsonError(message, status, refusedField(key));
  }

  const token = await hubFor(env, app).enroll(origin);
  return Response.json({ token }, { headers: { "Cache-Control": "no-store" } });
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

/** `field` names the input the error is about: "passphrase" or "code". */
function jsonError(error: string, status: number, field?: "passphrase" | "code"): Response {
  return Response.json(field ? { error, field } : { error }, { status, headers: { "Cache-Control": "no-store" } });
}
