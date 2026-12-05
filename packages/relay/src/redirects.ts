/**
 * Where the relay may send an OAuth sign-in (spec: "Which clients can sign in").
 *
 * The owner types the passphrase on the relay's own page, so the danger is a
 * client registered by someone else that sends the token to their server. The
 * relay therefore signs in only known hosted clients, programs on the user's own
 * computer, and whatever the owner adds. Arbitrary custom URL schemes are not
 * allowed: some, such as `microsoft-edge:` or Android `intent:`, forward to any
 * website.
 */

import { LOOPBACK_HOSTS } from "@tabwire/page/protocol";

export interface RedirectTarget {
  /** Who receives the token, for the consent page. */
  name: string;
  /** "local": a program on the user's own computer, which the consent page points out. */
  kind: "hosted" | "local" | "owner";
}

const KNOWN_CLIENTS: { name: string; kind: "hosted" | "local"; matches: (uri: string) => boolean }[] = [
  {
    name: "Claude",
    kind: "hosted",
    matches: (u) => u === "https://claude.ai/api/mcp/auth_callback" || u === "https://claude.com/api/mcp/auth_callback",
  },
  {
    // A fixed address when the server identifies its issuer (RFC 9207), otherwise one per connector.
    name: "ChatGPT",
    kind: "hosted",
    matches: (u) => u === "https://chatgpt.com/connector_platform_oauth_redirect" || /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/.test(u),
  },
  {
    // vscode.dev only forwards the result to the VS Code on this computer (vscode://, or a loopback
    // address), and refuses https targets (checked Dec 5): access goes to a local program.
    name: "VS Code",
    kind: "local",
    matches: (u) => u === "https://vscode.dev/redirect" || u === "https://insiders.vscode.dev/redirect",
  },
  {
    name: "Cursor",
    kind: "local",
    matches: (u) => u === "cursor://anysphere.cursor-mcp/oauth/callback",
  },
];

/** The client a redirect URI belongs to, or undefined if the relay won't send a token there. */
export function redirectTarget(uri: string, extra: string | undefined): RedirectTarget | undefined {
  for (const client of KNOWN_CLIENTS) if (client.matches(uri)) return { name: client.name, kind: client.kind };

  // Entries that aren't addresses are ignored rather than allowed to break the consent page.
  const owner = (extra ?? "").split(",").map((s) => s.trim()).filter((s) => URL.canParse(s));
  if (owner.includes(uri)) return { name: hostOf(uri), kind: "owner" };

  try {
    const u = new URL(uri);
    // Loopback (RFC 8252): Claude Code, Codex, Gemini CLI, Cursor and other programs on this computer.
    if (u.protocol === "http:" && LOOPBACK_HOSTS.includes(u.hostname)) return { name: "a program on this computer", kind: "local" };
  } catch {
    // not a URL
  }
  return undefined;
}

export function hostOf(uri: string): string {
  try {
    return new URL(uri).host || uri;
  } catch {
    return uri;
  }
}

/**
 * The CSP source that lets the consent form's redirect reach `redirectUri`.
 * CSP has no syntax for IPv6 hosts, so an [::1] callback needs all of http:;
 * custom schemes (cursor:) are allowed by scheme.
 */
export function formActionSource(redirectUri: string): string {
  if (!URL.canParse(redirectUri)) return "'none'";
  const u = new URL(redirectUri);
  if (u.protocol === "https:") return "https:";
  if (u.protocol === "http:") return u.hostname.startsWith("[") ? "http:" : u.origin;
  return u.protocol;
}
