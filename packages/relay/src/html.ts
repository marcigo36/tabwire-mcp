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
  :root { color-scheme: light dark; --fg: #1d1d1f; --muted: #6e6e73; --bg: #fff; --card: #f5f5f7; --accent: #2b59c3; --warn: #a15c00; --bad: #b3261e; }
  @media (prefers-color-scheme: dark) { :root { --fg: #f5f5f7; --muted: #a1a1a6; --bg: #1c1c1e; --card: #2c2c2e; --accent: #7ea2ff; --warn: #ffb35c; --bad: #ff8a80; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); }
  main { max-width: 440px; margin: 0 auto; padding: 28px 20px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  .muted { color: var(--muted); font-size: 13px; }
  .card { background: var(--card); border-radius: 10px; padding: 12px 14px; margin: 0 0 16px; }
  .card dt { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .04em; }
  .card dd { margin: 0 0 8px; font-weight: 600; word-break: break-all; }
  .card dd:last-child { margin-bottom: 0; }
  .warn { color: var(--warn); }
  .bad { color: var(--bad); }
  label { display: block; font-weight: 600; margin: 0 0 6px; }
  input[type=password] { width: 100%; font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--muted); background: var(--bg); color: var(--fg); }
  .actions { display: flex; gap: 10px; margin-top: 16px; }
  button { font: inherit; font-weight: 600; padding: 10px 16px; border-radius: 8px; border: 1px solid var(--muted); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
`;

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
<body><main>${body}</main>${script && nonce ? `<script nonce="${nonce}">${script}</script>` : ""}</body>
</html>`;
  return new Response(html, { status, headers });
}

export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

export function messagePage(title: string, message: string, status = 400): Response {
  return htmlPage({ title, status, body: `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>` });
}
