export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** JSON safe to embed inside a <script> element. */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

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
}

/** A small self-contained page with a strict CSP; never framed. */
export function htmlPage({ title, body, nonce, script, status = 200, headers = new Headers() }: PageOptions): Response {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'none'";
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptSrc}; connect-src 'self'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'`,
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
