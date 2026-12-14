import { CODE_MINUTES } from "./code";

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** JSON safe to embed inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

/** docs/assets/favicon.svg: the Tabwire mark, following the system's light or dark mode. */
const FAVICON = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><style>.ink{stroke:#17191F}.slot{fill:#4A55D4}@media (prefers-color-scheme: dark){.ink{stroke:#F1F2F5}.slot{fill:#8F98FF}}</style><path class="ink" d="M8 24 Q8 18 14 18 H17 L19.5 12.5 Q20.5 10 23 10 H31 Q33.5 10 34.5 12.5 L37 18 H50 Q56 18 56 24 V48 Q56 54 50 54 H14 Q8 54 8 48 Z" fill="none" stroke-width="6.5" stroke-linejoin="round"/><rect class="slot" x="20.5" y="28" width="7" height="14" rx="3.5"/><rect class="slot" x="36.5" y="28" width="7" height="14" rx="3.5"/></svg>`,
)}`;

const STYLE = `
  :root { color-scheme: light dark;
    --fg: #17191F; --muted: #5E6472; --bg: #FFFFFF; --well: #F2F3F6; --line: #ECEDF1; --accent: #4A55D4;
    --primary-bg: #4A55D4; --primary-fg: #FFFFFF; --slot-off: #C4C8D2; --halo: #ECEEFC; --warn: #A15C00; --bad: #B3261E; }
  @media (prefers-color-scheme: dark) { :root {
    --fg: #F4F5F8; --muted: #9BA1AE; --bg: #17191F; --well: #22252D; --line: rgba(255,255,255,.07); --accent: #8F98FF;
    --primary-bg: #F4F5F8; --primary-fg: #17191F; --slot-off: #3A3E4A; --halo: rgba(143,152,255,.14); --warn: #FFB35C; --bad: #FF8A80; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; color: var(--fg); background: var(--bg); }
  main { max-width: 440px; margin: 0 auto; padding: 48px 28px 40px; display: flex; flex-direction: column; gap: 24px; }
  #content { display: flex; flex-direction: column; gap: 24px; }
  .mark { width: 52px; height: 52px; border-radius: 16px; background: var(--well); display: grid; place-items: center; }
  .mark path { stroke: var(--fg); }
  .mark rect { fill: var(--slot-off); }
  .mark.on { background: var(--halo); box-shadow: 0 0 0 6px color-mix(in srgb, var(--accent) 8%, transparent); }
  .mark.on rect { fill: var(--accent); animation: plug .5s cubic-bezier(.2,.8,.2,1) both; }
  .mark.on rect + rect { animation-delay: .08s; }
  @keyframes plug { from { fill: var(--slot-off); transform: translateY(3px); } to { transform: none; } }
  @media (prefers-reduced-motion: reduce) { .mark rect { animation: none !important; } }
  h1 { font-size: 26px; line-height: 1.15; font-weight: 650; letter-spacing: -.02em; margin: 0 0 8px; }
  p { margin: 0; }
  .lead, .muted { color: var(--muted); }
  .small { color: var(--muted); font-size: 13px; line-height: 1.45; }
  .facts { display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; margin: 0; padding: 14px 16px; border-radius: 14px; background: var(--well); font-size: 14px; }
  .facts dt { color: var(--muted); }
  .facts dd { margin: 0; font-weight: 600; word-break: break-all; }
  .facts dd .muted { font-weight: 400; }
  .address { padding: 14px 16px; border-radius: 14px; background: var(--well); font: 14px/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace; word-break: break-all; }
  .warn { color: var(--warn); }
  .bad { color: var(--bad); }
  form { display: flex; flex-direction: column; gap: 20px; }
  .field { display: flex; flex-direction: column; gap: 8px; }
  label { font-size: 13px; font-weight: 600; }
  input[type=password], input[type=text] { width: 100%; height: 48px; padding: 0 14px; font: inherit; border-radius: 12px; border: 1px solid transparent; background: var(--well); color: var(--fg); }
  input.code { font: 17px ui-monospace, "SF Mono", Menlo, Consolas, monospace; letter-spacing: .08em; }
  code { font: 13px ui-monospace, "SF Mono", Menlo, Consolas, monospace; padding: 1px 5px; border-radius: 6px; background: var(--well); white-space: nowrap; }
  .lost { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .lost input[type=checkbox] { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); cursor: pointer; }
  .lost input[type=checkbox]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .lost label[for=lost] { color: var(--muted); font-size: 14px; font-weight: 400; cursor: pointer; }
  .lost label[for=lost]:hover { color: var(--fg); }
  .lost .field { flex-basis: 100%; margin-top: 4px; }
  #lost:not(:checked) ~ .field { display: none; }
  form:has(#lost:checked) .passphrase { display: none; }
  input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
  .actions { display: flex; flex-direction: column; gap: 8px; }
  button { font: inherit; font-weight: 600; height: 46px; border-radius: 12px; border: 1px solid transparent; background: transparent; color: var(--muted); cursor: pointer; }
  button.primary { background: var(--primary-bg); color: var(--primary-fg); }
  button.primary:hover { filter: brightness(1.08); }
  button:not(.primary):hover { color: var(--fg); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button:disabled { opacity: .5; cursor: default; }
  .footnote { color: var(--muted); font-size: 13px; line-height: 1.45; padding-top: 16px; border-top: 1px solid var(--line); }
`;

/** The Tabwire mark; its slots turn to the accent color once connected. */
const MARK = `<div class="mark" id="mark"><svg width="34" height="34" viewBox="0 0 64 64" aria-hidden="true"><path d="M8 24 Q8 18 14 18 H17 L19.5 12.5 Q20.5 10 23 10 H31 Q33.5 10 34.5 12.5 L37 18 H50 Q56 18 56 24 V48 Q56 54 50 54 H14 Q8 54 8 48 Z" fill="none" stroke-width="5.5" stroke-linejoin="round"/><rect x="20.5" y="28" width="7" height="14" rx="3.5"/><rect x="36.5" y="28" width="7" height="14" rx="3.5"/></svg></div>`;

export interface PageOptions {
  title: string;
  body: string;
  nonce?: string;
  script?: string;
  status?: number;
  headers?: Headers;
  /** Where the page's form may send the browser besides this relay, as a CSP source. */
  formAction?: string;
}

/** A small self-contained page with a strict CSP; never framed. */
export function htmlPage({ title, body, nonce, script, status = 200, headers = new Headers(), formAction }: PageOptions): Response {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'none'";
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src ${scriptSrc}; connect-src 'self'; form-action 'self'${formAction ? ` ${formAction}` : ""}; frame-ancestors 'none'; base-uri 'none'`,
  );
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="${FAVICON}">
<style>${STYLE}</style>
</head>
<body><main>${MARK}<div id="content">${body}</div></main>${script && nonce ? `<script nonce="${nonce}">${script}</script>` : ""}</body>
</html>`;
  return new Response(html, { status, headers });
}

export interface CodeFieldOptions {
  /** Ticked, for example when the code was refused. */
  checked?: boolean;
  /** A refusal to show under the field. */
  error?: string;
  /** Disabled until the enroll page knows who's asking. */
  disabled?: boolean;
}

/**
 * The way in for an owner who lost the passphrase: a code from the CLI, in a
 * field of its own. In the passphrase field, a password manager would offer to
 * save the code as the new passphrase. Ticking "I lost my passphrase" shows the
 * code's field and hides the passphrase's (the one with class "passphrase"),
 * without a script, so the page asks for one thing at a time. The box is sent
 * with the form (`lost=yes`) and decides which of the two is checked: a field
 * CSS hides is still sent, so which one is filled in can't decide.
 */
export function codeField({ checked = false, error, disabled = false }: CodeFieldOptions = {}): string {
  return `
<div class="lost">
  <input type="checkbox" id="lost" name="lost" value="yes"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
  <label for="lost">I lost my passphrase</label>
  <div class="field">
    <p class="small" id="code-help">On a computer, run <code>npx tabwire-relay code</code> and enter the code it shows. It works instead of the passphrase for ${CODE_MINUTES} minutes.</p>
    <label for="code">Code</label>
    <input id="code" name="code" class="code" type="text" autocomplete="one-time-code" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="64" placeholder="xxxx-xxxx"${error ? ' aria-invalid="true" aria-describedby="code-help code-error" autofocus' : ' aria-describedby="code-help"'}${disabled ? " disabled" : ""}>
    <p id="code-error" class="bad" role="alert"${error ? "" : " hidden"}>${error ? escapeHtml(error) : ""}</p>
  </div>
</div>`;
}

export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

export function messagePage(title: string, message: string, status = 400): Response {
  return htmlPage({ title, status, body: `<div><h1>${escapeHtml(title)}</h1><p class="lead">${escapeHtml(message)}</p></div>` });
}
