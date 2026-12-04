# Tabwire MCP design spec: let any AI agent see and edit any web app

Dec 4, 2026 · @Marton · Final, ready for implementation

This file is the source of truth. Decisions made along the way are recorded where they apply, with their date.

## Summary

Tabwire MCP lets an open browser tab expose its tools to AI agents, with one MCP connector per app. It's built and tested with Claude first, but the relay is a standard MCP server with standard OAuth, so ChatGPT, Cursor, VS Code and other MCP clients can use it too (decided Dec 4: advertise it for any agent). Each user runs their own relay on their own free Cloudflare account, set up with one command. Later, an app provider could host a relay for its users instead. Tabwire borrows ideas from tab-mcp but none of its code ([tab-mcp](https://glama.ai/mcp/servers/ractive/tab-mcp)).

There is no central service. The project publishes packages, a setup script and a tutorial, and never handles other people's requests, data or bills.

Three choices keep the code small:

- **The relay is the MCP server.** It runs version 2 of the official TypeScript SDK on Cloudflare Workers, so protocol updates come from the SDK rather than from our code ([SDK docs](https://ts.sdk.modelcontextprotocol.io/v2/)).
- **OAuth comes from a library.** Cloudflare's workers-oauth-provider v1 implements the 2026-07-28 authorization spec, including CIMD, and still serves DCR clients ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)).
- **The page speaks a tiny protocol.** It registers tools, keeps one WebSocket open and answers calls. It contains no MCP server.

**Goals (v1)**

- `@tabwire/page`, which registers tools, finds the user's relay, and shows the connect dialog.
- `@tabwire/collections`, which generates tools from an app's own load, validate and save code, so any storage works.
- `@tabwire/relay` and the `npx tabwire-relay deploy` setup script. Setup needs a computer once, and everything after that works from an iPad.
- Claude Code, claude.ai, the desktop app and the iPad app all work. Other MCP clients work where the relay allows their sign-in (see "Which clients may sign in").
- Local development with `npx tabwire-relay dev`.

**Non-goals (v1)**

- A shared public relay, an app registry and a dashboard.
- A Deploy to Cloudflare button, and a fully browser-based installer.
- Sites without the library, mirroring tools into WebMCP, and browser extensions.
- Pairing through an app's own sign-in (OIDC). The owner passphrase is the only key.
- Storing or syncing app data, and clicking or reading the DOM.
- UI inside the chat through MCP Apps, planned for v2.
- A relay picker page that shares the relay address across apps. In v1, users paste it once per app and browser.
- Provider-hosted relays. They wait for the first app provider who asks, and the design leaves room for them.

## Users and scenarios

There are two roles. App authors add the library to their apps, and end users run their own relay and connect Claude to each app. Later, an app provider could take the end user's place by hosting a relay for its users.

| Scenario | Role | Where | Flow |
| --- | --- | --- | --- |
| Set up a relay | End user | A computer, once | Run `npx tabwire-relay deploy`, log in to Cloudflare, choose a passphrase, then paste the printed address into each app's connect dialog once. |
| Edit a MAGUS character in Codex Magica from an iPad | End user | Claude iPad app | Add the `…/s/codex-magica/mcp` connector of your own relay once on claude.ai. Safari and Claude sit side by side. Claude calls `update_character`, and Codex Magica validates and saves to Firestore. |
| Use someone else's app | End user | claude.ai or the iPad app | Needs the app to add `@tabwire/page` and the collections helper. The connector is `…/s/<app>/mcp` on your own relay. |
| Develop Codex Magica on localhost | App author | Claude Code | Run `npx tabwire-relay dev` and point Claude Code at `http://localhost:8787/s/codex-magica/mcp`. |
| Several apps in one chat | End user | Any | There's one connector per app. The user turns on the ones the chat needs. |

## Architecture

Claude speaks MCP to the user's own relay, and the relay speaks a small WebSocket protocol to the tab. Each app has one Durable Object, which holds the sockets of the app's open tabs and remembers its tools while every tab is closed.

```
 claude.ai, desktop and iPad apps            Claude Code
 (one custom connector per app)              (your relay or wrangler dev)
            |  MCP over HTTPS, one connector per app  |  (dashed: localhost:8787)
            v                                         v
 +------------------ Your relay on Cloudflare ----+   +-------------------------+
 | /s/app-name/mcp          OAuth and enrollment  |   | wrangler dev            |
 | Worker, SDK v2 handler   workers-oauth-provider|   | same Worker on localhost|
 | 2026-07-28 + 2025 eras   passphrase enrolls    |   | for development         |
 |                          browsers              |   +-------------------------+
 | AppHub, one Durable Object per app             |              |
 |  - holds the sockets of the app's open tabs    |              | ws://localhost
 |  - calls the one tab holding the connection    |              |
 |  - caches the tools                            |              |
 +------------------------------------------------+              |
            ^  small JSON messages over wss                      |
            v                                                    v
 +---------------- Browser tabs, any device ----------------------------------+
 | Your app + @tabwire/page + @tabwire/collections                            |
 |  registers tools, enrolls with your passphrase, hears of each AI call      |
 |  generated tools call the app's own list, get, apply and save code         |
 +----------------------------------------------------------------------------+
            |  the app's own save code
            v
   The app's own storage: localStorage, IndexedDB, Firestore, a REST API,
   or none. Tabwire never touches it.
```

_Diagram: Tabwire architecture, hosted (solid) and local (wrangler dev) paths._

A tool call from Claude reaches the Worker that serves the app's address on the user's relay. The Worker checks the token, finds the app's Durable Object and forwards the call to the one tab that holds the app's connection. The app then carries it out with its own code and storage. Under `wrangler dev`, the same Worker runs on localhost for Claude Code.

## Page library and collections helper

The page side is two small packages. `@tabwire/page` handles tools, the connection and the UI. `@tabwire/collections` generates tools from an app's data functions, so any storage works. The target is no runtime dependencies apart from a small JSON Schema validator.

```ts
import { Tabwire } from "@tabwire/page";
import { exposeCollection } from "@tabwire/collections";

// relay: "user" (the default) uses the relay address the user pastes in the connect dialog.
// An app provider that hosts a relay sets its address instead.
const tw = new Tabwire({ app: "codex-magica", relay: "user" });

exposeCollection(tw, {
  name: "character",                         // → list_characters, get_character, …
  schema: characterSchema,                   // JSON Schema 2020-12
  list: () => store.characters.map(c => ({ id: c.id, name: c.name })),
  get: id => store.byId(id),
  version: id => store.byId(id)?.updatedAt,  // any opaque string
  apply: async (id, next) => {               // next = the item with the patch applied
    const errors = validateCharacter(next);
    if (errors.length) return { ok: false, errors };
    await saveCharacter(next);               // the app's normal save path
    return { ok: true, version: next.updatedAt };
  },
  create: async item => {                    // optional, same result shape as apply
    const errors = validateCharacter(item);
    if (errors.length) return { ok: false, errors };
    const saved = await addCharacter(item);
    return { ok: true, id: saved.id, version: saved.updatedAt };
  },
  remove: id => deleteCharacter(id),         // optional
});

tw.registerTool({
  name: "level_up",
  description: "Level a character up using the class progression table",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  annotations: { readOnlyHint: false, destructiveHint: false },
  execute: ({ id }) => levelUp(id),
});

connectButton.onclick = () => tw.openConnectDialog();
```

**What `@tabwire/page` does**

- **Finds the relay.** With `relay: "user"`, the first Connect asks the user to paste their relay address, and the page remembers it in localStorage.
- **Checks the relay version.** Each release states the minimum relay version it needs. If the relay reports an older version, the dialog says: "This app needs a newer relay. Next time you're at your computer, run `npx tabwire-relay@latest deploy`", with a copy button.
- **Enrolls the browser once.** The first Connect opens the relay's enroll page in a popup. The enrollment token it returns stays in localStorage, so reloads and new tabs connect without asking again.
- **Holds one WebSocket to the relay, in one tab at a time.** The app's connection belongs to one tab; calls go only there. A tab that connects on its own (on load, after a reload or a dropped socket) gets it only if it already holds it or no tab is connected. Otherwise its status is `in-use-elsewhere`, and the dialog offers **Use here**, which calls `tw.takeOver()`. Taking over is always deliberate: the other tab stays disconnected until someone takes it back, so two tabs never fight over the connection. An app that wants the connection to follow the user can call `takeOver()` itself, for example on focus or when an edit starts (decided Dec 4: predictable beats seamless).
- **Tells the app before every AI call.** `beforeAgentCall({ tool, args, client, readOnly, signal })` runs before each call, ahead of the tool. The app can show that an AI is working, close an open editor, or ask the user. Throwing refuses the call: the tool doesn't run and the agent gets the message, so it can tell the user what would help. `readOnly` is true only for tools marked `readOnlyHint`. Its time counts against the call's timeout. There's no separate "agent is working" flag; an app that wants an indicator keeps it from this hook (decided Dec 4).
- **Shows the connect dialog.** It shows the app's connector address to add in Claude, whether the relay is reachable, and a Forget this browser button.
- **Leaves approval to the AI client.** The library shows no prompts of its own before a call. Claude's connector settings already let the user set each tool to always allow, ask first, or blocked, and the tool's `annotations` (`readOnlyHint`, `destructiveHint`) inform those defaults. An app that wants its own prompt shows it in `beforeAgentCall` and raises the tool's `timeoutMs`; that's the app's choice, not the library's job (decided Dec 4).
- **Cleans up after itself.** `tw.destroy()` closes the connection and removes the dialog, listeners and timers, for apps that create and drop instances (React remounts, hot reload).
- **Translatable text.** All UI text sits in one table an app can translate, for example into Hungarian for Codex Magica.
- **React hook.** It includes a React hook, `useTabwire`.

| Generated tool | What it does | Marked as |
| --- | --- | --- |
| `list_characters` | Item summaries, as many as fit in one result; `offset` continues the list | Read-only |
| `get_character` | One item, or only the requested `fields`, plus its version | Read-only |
| `create_character` | Creates an item through the optional `create` | Can be undone |
| `update_character` | Applies a JSON Patch against the version the AI read | Can be undone |
| `delete_character` | Removes an item through the optional `remove` | Destructive |
| `undo_last_change` | Restores the previous version of the last item changed, in any collection | Changes data |

**Patch semantics**

- Claude sends an RFC 6902 JSON Patch together with the version it read. The helper applies it to a copy and passes the result to `apply`.
- If the version has changed in the meantime, the helper reports a conflict with the current version, and Claude reads the item again.
- Validation errors come back as structured messages that Claude can fix before resending.
- The helper keeps the last 20 versions of each item in memory. `undo_last_change` is registered once per page, however many collections it exposes, and undoes the most recent change in any of them. If that item has changed since, it reports a conflict; if it was deleted, there's nothing to undo; otherwise it sends the previous version back through `apply`. The tool goes away with the last collection that uses it.

**Size control**

- `get_<item>` accepts `fields`, a list of JSON Pointers, so Claude can read only part of a large item.
- Strings over 32 KB, such as data-URL portraits, are replaced with `{ "$omitted": "image/png, 812 KB" }` and can't be patched.
- Results stay under Claude's 25,000-token limit for a tool result ([Claude docs](https://claude.com/docs/connectors/faq)). The helper measures the whole result, which carries the data twice (as text and as `structuredContent`), and asks for `fields` before the page would refuse it.

## What we take from tab-mcp

tab-mcp is the reference design. We read its protocol document and decision log, and copy none of its code. The table shows what we adopt and where we differ.

| Idea | tab-mcp | Tabwire |
| --- | --- | --- |
| One address per app, `/s/<app>/mcp` | Yes | Same |
| A page secret in localStorage, so reloads keep the same identity | Yes | An enrollment token issued by the relay instead |
| A pairing code shown in the page and typed on the relay's sign-in page | Yes | Not needed on a personal relay: the owner passphrase enrolls browsers and authorizes Claude |
| "Page not open" returned as a message the model can act on, after a short wait | Yes | Same, and `tools/list` still answers from a cache |
| Confirmation in the page for risky tools, and "always allow" per client | Yes | No: Claude's per-tool permissions handle approval, guided by `annotations` |
| Which sites may connect | A static list in the environment, set by the relay operator | The owner passphrase enrolls each browser for an app |
| Who speaks MCP | The page runs its own MCP server, and the relay tunnels HTTP | The relay runs SDK v2, and the page speaks a small JSON protocol |
| OAuth and CIMD | Hand-written, with no dependencies | workers-oauth-provider v1 |
| Hosting | One process with SQLite, run by each site | Each user's own Cloudflare account |
| Browser extension, WebMCP, browser sign-in, OIDC pairing, relay-less mode | Yes | Not built |

**Why the relay speaks MCP.** The official SDK follows the spec, so the page needs no protocol code. The relay can also answer `tools/list` from its cache while the tab is closed. The cost is that the relay has to understand tool lists instead of passing bytes through, and with the SDK that takes little code.

## Wire protocol: page to relay

The page opens one WebSocket to `wss://<relay>/v1/page?app=<app>` and exchanges small JSON messages over it. MCP never crosses this link. The app id is not secret; it only picks the app's Durable Object.

| Message | Direction | Contents |
| --- | --- | --- |
| `hello` | Page to relay | Protocol version, app id, enrollment token, tool list, page title, tab id, and whether to take the connection over |
| `welcome` | Relay to page | Relay version, and whether this tab got the connection; if not, why (`bad-token`, `in-use`, …) |
| `tools` | Page to relay | The new tool list after a change |
| `call` | Relay to page | Call id, tool name, arguments, and which client is calling |
| `ack` | Page to relay | Call id, sent the moment a call arrives |
| `result` | Page to relay | Call id and the MCP `CallToolResult` |
| `cancel` | Relay to page | Call id: the relay gave up on the call |
| `forget` | Page to relay | Forget this browser: delete its enrollment |

- The enrollment token travels only inside the encrypted socket, never in a URL. The relay stores only an HMAC of it, keyed by the owner passphrase.
- The relay closes any socket that lacks a valid enrollment token for its app. An enrollment is bound to the origin it was made for, and the relay checks it against the socket's `Origin` header, which page scripts can't forge.
- The relay validates tool arguments against the cached `inputSchema` before forwarding a call, using the SDK's Workers-safe validator. The page library therefore has no validator of its own.
- A heartbeat runs every 30 s through the Durable Object's automatic response, so idle pages cost almost nothing ([Cloudflare docs](https://developers.cloudflare.com/durable-objects/api/websockets)).
- **One tab at a time.** The hub remembers which tab holds the app's connection (by its `tabId`) and sends calls only there. A `hello` without `takeOver` is accepted if it comes from that tab or if no tab is connected; otherwise the relay answers `in-use` and closes the socket (4423). A `hello` with `takeOver` always gets the connection: the previous tab's socket takes no new calls, finishes the ones it's running, then closes with 4409, and that page stays disconnected. The page sends `takeOver` only on a user's action (Use here, finishing enrollment, a new relay address) or the app's `takeOver()` call, never on its own reconnects; otherwise a frozen iPad tab coming back would silently take the connection from the computer in use. Browsers copy sessionStorage when duplicating a tab, so a duplicate starts with the same `tabId`; the tab that loses the connection takes a new one. The relay can't tell a duplicate from the same tab's own dead socket, so the original's socket closes at once rather than after its running call: if one was running, the AI is told it may or may not have taken effect. Accepted as rare (review, Dec 4).
- **Half-open sockets.** iPad Safari drops a background tab's socket without a close frame, so the relay can keep a dead socket that still looks open (first iPad test, Dec 4). Three defences: each tab sends a stable `tabId` in `hello`, and a reconnecting tab replaces its old socket; the page sends `ack` as soon as a call arrives, and a socket that doesn't ack within 4 s is closed while the call waits for the tab to reconnect; and the page pings on returning to the foreground and reconnects if no pong arrives within 3 s.
- **Frozen pages.** iPad Safari freezes a page that's off screen, timers included, so the page can't keep its socket alive or reconnect until it's shown again (second iPad test, Dec 4: two calls answered, then the page went silent). The page reconnects on `visibilitychange`, `focus`, `pageshow` (back/forward cache) and `resume`, and a 5 s self-check that runs late reveals a freeze the page wasn't told about. A socket stuck in CONNECTING for 10 s is abandoned. Two in a row while the relay answers HTTP is WebKit bug 308073 ([bug](https://bugs.webkit.org/show_bug.cgi?id=308073)), which only a reload fixes: the dialog offers a Reload button, and a page that loses nothing on reload can set `reloadWhenStuck` (at most once per 5 minutes).
- **Versions.** The relay has its own version number, which changes only when the Worker code changes. Newer relays stay compatible with older page libraries, so updating for one app never breaks another.
- **Limits.** Messages are capped at 4 MB, while Workers allow 32 MiB ([Cloudflare docs](https://developers.cloudflare.com/workers/runtime-apis/websockets/index.md)). Calls time out after 20 s by default, and a tool can raise that to 120 s.

## Tools Claude sees

Each app's connector shows that app's own tools. The relay serves them through SDK v2's `createMcpHandler`, which answers 2026-07-28 requests and, by default, 2025-era requests too ([guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)).

- **A stable list.** `tools/list` returns the tools the page last sent, in a fixed order, even while the tab is closed. Names come from the app's code, so the list changes only when the app does.
- **No tab open.** A call waits up to 90 s for the page to reconnect, long enough for the user to switch to Safari and back (`TAB_WAIT_SECONDS`, at most 240; Claude allows a call 300 s). After that it returns a normal result with a next step: "Codex Magica isn't open, or the browser paused it… Ask the user to open Codex Magica in their browser, or switch back to it, then call again. If it's open in more than one tab, the user picks the tab to use with its Connect button."
- **Server instructions.** The MCP `instructions` tell Claude that the tools run in a browser tab, and to add one short note the first time it calls them in a conversation: if the page is open on a phone or tablet, switch to it and keep it on screen until Claude reports back. The note is the same on every device: Claude can't tell where the page runs, and on a computer it costs one sentence.
- **One connector per app, any device.** A Claude token belongs to the app, not to a page. Calls reach the tab that holds the connection, on the Mac or the iPad; Use here moves it, so switching devices never means re-pairing.
- **Instructions.** Guidance for the whole app goes into the tool descriptions.
- **Results.** Each result carries `structuredContent` plus a short text summary, and stays under 25,000 tokens.

## Enrolling browsers and authorizing Claude

Nobody needs an account with the Tabwire project. A personal relay has one owner, and the owner passphrase chosen during setup is the only key: it enrolls each browser and authorizes each Claude connector.

**Enrolling a browser**, once per app and browser

1. The user taps Connect in the page. If the page doesn't know the relay address yet, it asks for it first.
2. The page opens the relay's enroll page in a popup. The popup learns the page's origin from a `postMessage` handshake, where the browser vouches for `event.origin`. It shows the app id and that origin, and asks for the owner passphrase.
3. The relay posts an enrollment token back to that exact origin, and the page keeps it in localStorage.

**Authorizing Claude**, once per app and Claude account

1. The connect dialog shows the app's connector address, for example `https://tabwire-relay.<name>.workers.dev/s/codex-magica/mcp`.
2. The user adds it in Claude under Settings > Connectors, on the web or in the desktop app. It then works in the iPad app too.
3. Claude starts the OAuth sign-in. The relay's authorize page shows the app id and the origins enrolled for it, and asks for the owner passphrase.
4. workers-oauth-provider issues a token tied to the app, not to a page, so it reaches the app's tabs on every enrolled device.

**Passphrase lockout.** Ten wrong passphrases within 15 minutes, on the enroll or the authorize page, lock both for the rest of that window. The count is global, not per IP: someone who knows the relay address can keep the owner from connecting new browsers or signing in new clients, but everything already connected keeps working. Kept that way for simplicity (review, Dec 4).

**Free-plan quotas.** The relay address isn't secret, and a few public endpoints cost something. KV is the tightest: the free plan allows 1,000 writes a day, and sign-ins and token refreshes need them. Client registration needs no passphrase and writes to KV, so the relay allows 100 new registrations a day in all (counted in the `Owner` Durable Object; more get a 429 until the next UTC day). It also keeps no KV copy of client metadata documents (`clientIdMetadataDocumentFallback: false`), which anyone could otherwise trigger. A stranger can still use up the day's registrations and block *new* sign-ins, never existing ones (review, Dec 4).

**Which clients may sign in.** The owner types the passphrase on the relay's own page, so the risk is a client someone else registered that sends the token to their server. The relay therefore sends sign-ins only to a named list of known clients, to programs on the user's computer, and to addresses the owner adds (`packages/relay/src/redirects.ts`):

| Client | Redirect URIs |
| --- | --- |
| Claude | `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` |
| ChatGPT | `https://chatgpt.com/connector_platform_oauth_redirect` (when the issuer is identified per RFC 9207), otherwise `https://chatgpt.com/connector/oauth/<id>` ([OpenAI docs](https://developers.openai.com/plugins/build/auth?site_locale=en)) |
| VS Code | `https://vscode.dev/redirect`, `https://insiders.vscode.dev/redirect`, or loopback ([VS Code issue](https://github.com/microsoft/vscode/issues/278512)) |
| Cursor | `cursor://anysphere.cursor-mcp/oauth/callback`, or loopback in newer versions ([forum](https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019)) |
| Local programs | `http://localhost`, `127.0.0.1` or `[::1]`, any port (RFC 8252): Claude Code, Codex, Gemini CLI and others |
| Anything else | The owner's `ALLOWED_REDIRECT_URIS` secret, comma-separated exact URIs |

Arbitrary custom URL schemes aren't allowed, because some forward to any website (`microsoft-edge:https://…`, Android `intent:`, `web+…` handlers that web pages register). The OAuth library is set to accept app schemes at all (`allowPrivateUseRedirectUris`), so Cursor's `cursor://` works; this list is the actual gate. The consent page's CSP `form-action` names the one client the form redirects to, because browsers apply it to the redirect after the form is sent: a fixed list had blocked `cursor://` in Chrome and Safari, and `[::1]` in Chrome (found in review, Dec 4). The consent page names the client and where access goes, and warns when it goes to a program on the computer. Only Claude has been tried end to end; the other clients' addresses come from their docs and forums, and need a real sign-in before release.

**Revoking.** Forget this browser in the dialog removes one enrollment. Disconnecting in Claude removes Claude's grant. Changing the passphrase (`npx tabwire-relay passphrase`) signs out everyone at once: enrollments are stored as HMACs keyed by the passphrase, and each client grant carries a stamp derived from it, so neither matches after the change. Each app's hub also notices the new passphrase and clears its old enrollments, so the consent page doesn't list pages that can no longer connect. There's no separate revoke command and no admin endpoint (decided Dec 4: one lock, nothing else to manage). A lost device is out of scope.

A provider-hosted relay serves users who don't know any passphrase, so it would pair each page with a code instead, as tab-mcp does. That design waits until provider mode is built.

**One issuer per app.** workers-oauth-provider fixes its list of resources when it is constructed, but apps appear at runtime. So each app is its own small authorization server, built per request: issuer `https://<relay>/s/<app>`, resource `https://<relay>/s/<app>/mcp`, with `/s/<app>/authorize`, `/s/<app>/oauth/token` and `/s/<app>/register` beneath it. All apps share one KV namespace. Every token's audience is a single app's resource, which is what ties a Claude token to an app.

**OAuth details.** workers-oauth-provider v1 publishes RFC 9728 metadata and answers requests without a token with a 401 that points to it. It rejects tokens issued for other resources, and supports both CIMD and DCR ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)). Claude uses CIMD when the metadata advertises it, and DCR otherwise ([Claude docs](https://claude.com/docs/connectors/building/authentication)). Claude's callbacks are documented in a [help article](https://support.claude.com/en/articles/11503834).

## Local mode for Claude Code

`npx tabwire-relay dev` runs the same bundled Worker, Durable Objects and database on your own machine under `wrangler dev`, so local and hosted mode share one codebase.

```sh
npx tabwire-relay dev   # relay on http://localhost:8787
claude mcp add --transport http codex-magica http://localhost:8787/s/codex-magica/mcp
```

- **Page setting.** In development the page uses `relay: "http://localhost:8787"`, and `debug: true` logs connection events and calls to the console.
- **Passphrase.** Generated on the first run, kept in `~/.config/tabwire/relays.json`, and printed at every start. State persists in `~/.config/tabwire/dev-state`, so enrollments survive restarts.
- **Working on the relay itself.** In this repo, `npm run dev:relay` runs it from source with live reload, reading the passphrase from a git-ignored `.dev.vars`.
- **What can reach it.** Only Claude Code on the same machine can. claude.ai and the iPad app connect from Anthropic's servers, so they need a deployed relay.
- **To verify.** Check that Claude Code completes the OAuth sign-in against `http://localhost`. If it doesn't, put a tunnel in front.
- **Public pages.** When a deployed page, such as one on GitHub Pages, connects to the local relay, Chrome asks once for permission to reach loopback ([Chrome LNA guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)).
- **From the iPad.** Use your deployed relay, or drive the Mac's Claude Code session through Remote Control.

## Setting up and updating a relay

A relay is one Worker with two Durable Object classes (`AppHub`, one per app, and `Owner`, a single instance for the passphrase lockout) and one KV namespace. The `tabwire-relay` CLI deploys it to the user's own Cloudflare account. Setup needs a computer with Node.js once, and after that everything works from the iPad.

| Command | What it does |
| --- | --- |
| `npx tabwire-relay deploy` | Deploys the relay, or updates it to the CLI's version |
| `npx tabwire-relay dev` | Runs a relay on this computer (see local mode) |
| `npx tabwire-relay passphrase` | Changes the owner passphrase, signing out every browser and Claude connection |
| `npx tabwire-relay remove` | Deletes the Worker and its KV namespace, after the user types the Worker's name |

All take `--name` (default `tabwire-relay`) and `--account` for logins with several Cloudflare accounts.

**What deploy does**

1. It logs in to Cloudflare through Wrangler if needed, opening the browser. A free account is enough.
2. It finds the KV namespace `<name>-oauth` by title, or creates it.
3. On the first run only, it asks for the owner passphrase (at least 10 characters), or generates one when the user presses Enter: four groups of four letters and digits, easy to type on an iPad. Without a terminal it reads `TABWIRE_PASSPHRASE` or generates one.
4. It deploys the relay bundled inside the CLI package (one minified file, uploaded without rebundling), with the passphrase as a secret in the same upload.
5. It waits until `/v1/info` answers, then prints the relay address, the passphrase if it generated one, and the next steps.

**Re-running is safe.** The script finds the existing Worker and KV namespace by name instead of creating new ones, so enrollments and grants survive. Secrets persist across deploys, and the Durable Object migrations ship inside the package, so they always run in order. It records each deployed relay in `~/.config/tabwire/relays.json`.

**A first-deploy quirk.** Right after a Worker's first upload, Cloudflare's API can briefly report it missing when Wrangler turns on its workers.dev address. The CLI deploys again, up to three times (seen Dec 4).

**Updates.** `npx tabwire-relay@latest deploy` updates the relay in place. Users are told only when an app they use ships a page library that needs a newer relay, as the page library section describes. There's no cron job and no check against npm.

**Cost.** A personal relay fits the free Workers plan, where Durable Objects run with zero commitment ([changelog](https://developers.cloudflare.com/changelog/2025-04-07-durable-objects-free-tier)). Going over a free limit makes further operations fail with an error rather than adding charges ([Cloudflare docs](https://developers.cloudflare.com/durable-objects/platform/pricing)). A runaway client therefore can't produce a bill.

**Provider-hosted relays, later.** An app provider deploys the same package with `--provider` and a list of its origins. One relay then serves all of that app's users, who pair with a code and need no relay of their own. By my estimate from Cloudflare's price list, that costs the provider about $5 a month up to roughly 100 active users, and around $100 at 10,000.

**Privacy.** The project runs no servers at all, so it never sees anyone's data. Each relay passes tool arguments and results through without logging or storing them. Its operator is the user, or the app provider for a hosted relay.

**Distribution.** Each app is a separate custom connector in Claude, and Free Claude plans allow only one custom connector ([help article](https://support.claude.com/en/articles/11175166-custom-connectors)). Once provider mode exists, a provider-hosted relay will have a fixed address that its provider can submit to the Connectors Directory for one-click setup ([submission guide](https://support.claude.com/en/articles/12922490)).

## Security and safety

One rule shapes the rest: Claude can do only what an app has explicitly declared. The relay defines no tools of its own, and the page library has no eval, DOM or raw-storage tool.

| Threat | Example | Mitigation |
| --- | --- | --- |
| Prompt injection from page data | The text of a shared homebrew item tells Claude to delete every hero | Deletes ask the user in the page first. Claude asks before connector tool calls unless the user turns that off. Every edit can be undone. |
| Look-alike site | evil.example names itself "Recipe Box" | The enroll page shows the verified origin, and only the owner passphrase enrolls a browser. |
| Someone finds a relay address | A connector address is shared by mistake | Without the owner passphrase, a stranger can neither enroll a page nor authorize Claude. Free-plan limits cap any abuse, and over a limit calls fail rather than costing money. |
| Leaked enrollment or Claude token, or a leaked passphrase | A token ends up in a log | The relay stores only keyed hashes. Forget this browser or disconnecting in Claude ends one; `npx tabwire-relay passphrase` ends them all. |
| Runaway edits | Claude loops on bad patches | Version checks, undo, and rate limits per app |
| Relay operator reads the data | Someone else's server sees your app data | A personal relay runs on the user's own account. A provider-hosted relay is run by the provider whose app holds the data anyway. Neither logs arguments or results. |

## Platform constraints

The biggest unknown is the iPad: how long Safari keeps a tab's socket alive in the background. The first milestone tests that on tab-mcp before any code is written.

| Surface | Constraint | Design response |
| --- | --- | --- |
| iPad Safari | A page off screen is frozen within seconds to a minute: no JavaScript, no timers, and its socket dies without a close event. No web API lifts this. | Reconnect the moment the page is shown, wait 90 s for the user to switch, and tell Claude to ask for that. |
| Setup | Needs a computer with Node.js and a terminal | Done once. Using, enrolling and authorizing work from any device, and the page says when an update is needed. |
| Claude mobile apps | A connector must first be added on the web or in the desktop app | The onboarding text says so |
| claude.ai and Desktop | Connect from Anthropic's servers | Relays are deployed Workers with public HTTPS addresses |
| claude.ai and Desktop | Calls time out at 300 s, and results are capped at 25,000 tokens | The helper's fields and omitted large strings |
| Clients on the 2025 revisions | Expect the older protocol, and some register only through DCR | SDK v2 serves both revisions, and the OAuth library accepts DCR. Test VS Code and Cursor anyway. |
| Browsers that block popups | The enroll popup can't open | It opens only from a tap on Connect, which browsers allow |
| Chrome | Public pages need permission to reach loopback | Use `wrangler dev` from localhost pages unless it's set up for others |
| Apps with a strict CSP | `connect-src` may block the relay | Personal relays live on `*.workers.dev`, so the setup docs tell authors to allow that, or their own relay's address |

## Build notes

These notes are for whoever implements the spec, so the first commits land in the right shape.

**Repository layout:** one npm workspace.

- `packages/page`: `@tabwire/page`
- `packages/collections`: `@tabwire/collections`
- `packages/relay`: `@tabwire/relay`, the Worker and its Durable Object
- `packages/cli`: `tabwire-relay`, the setup script. Its build bundles the relay into `relay/worker.js`, so `npx` needs nothing else.
- `examples/demo`: a plain HTML page with one collection, used by the tests and the tutorial
- `docs`: this spec and the tutorial

**What the relay stores**

- KV: OAuth clients, grants and tokens, managed by workers-oauth-provider.
- Durable Object SQLite: the cached tool list, the page title, and the keyed hashes and origins of enrollments (`AppHub`); failed passphrase attempts (`Owner`). Calls in progress live only in memory.
- A Worker secret (`OWNER_PASSPHRASE`): the owner passphrase.
- Nothing else. Tool arguments and results are never stored.

**Testing**

- Unit tests for the collections helper: applying patches, version conflicts, omitted fields and undo.
- Relay integration tests under `wrangler dev`, driving `/s/<app>/mcp` with the official SDK's client: a cached `tools/list`, calls to a connected test page, and the "page not open" result.
- End-to-end tests with Playwright (`npm run test:e2e`), in Chrome and WebKit: the demo connects through the real dialog and passphrase popup to `tabwire-relay dev` (the bundle users download); an SDK client signs in and calls `level_up`, reads, patches and undoes, and the page shows each change; a reload reconnects on its own; a wrong passphrase is refused; Forget this browser makes the relay refuse the old token; `beforeAgentCall` refuses a write while the demo's "Let the AI make changes" is off; a second tab waits, takes over with Use here, and the first tab takes it back. The connect dialog's shadow root is open so tests and assistive tools can reach it (it never protected anything from the app's own scripts).
- Manual checks at each milestone gate: Claude Code against `wrangler dev`, then claude.ai and the iPad against a deployed relay.

## Milestones and open questions

Validate the idea on tab-mcp first, without writing any code. Then build the core locally, add the setup script and browser enrollment, and finally release.

| Milestone | Scope | Gate |
| --- | --- | --- |
| M0 · Validate | Try the tab-mcp demos with Claude on iPad. No code written. | An iPad edit works through tab-mcp |
| M1 · Local core | Page library, relay, collections helper under `wrangler dev` | Claude Code edits a character end to end |
| M2 · Own relay | Setup script, OAuth, enrollment, passphrase change | An iPad edit lands in Codex Magica |
| M3 · Release | npm packages, tutorial | A friend sets up a relay from the tutorial alone |
| After release (v2) | Provider-hosted relays · relay picker · MCP Apps view in chat · userscript for other sites | — |

There are no dates yet. Each milestone starts when the previous gate passes.

**Decided during implementation**

- [x] SDK v2 on Workers: `createMcpHandler(factory).fetch(request, { authInfo })` is a web-standard handler and runs as is. workers-oauth-provider's `OAuthResourceServer` checks the token and then calls it. The SDK lives in `@modelcontextprotocol/server` 2.x, not in `@modelcontextprotocol/sdk`.
- [x] Argument validation: the relay validates, the page doesn't. The collections helper still validates the patched item against the collection schema before calling `apply`.
- [x] The collections helper stays a separate package, so `@tabwire/page` has no runtime dependencies.
- [x] One tab holds an app's connection; another tab takes it only when the user (or the app) asks. Replaced routing to the most recently active tab, which could silently send calls to a stale tab (decided Dec 4).
- [x] `beforeAgentCall` runs before every call, not once per burst (nobody can tell where a burst ends), and can refuse it. No separate "agent is working" flag (decided Dec 4).

**Open questions**

- [ ] Do ChatGPT, VS Code and Cursor sign in and call tools end to end? Their redirect URIs are allowed from their docs and forums, untested. Also check whether ChatGPT needs the RFC 9207 `iss` parameter from the authorization response.

- [x] iPad Safari: a page off screen is frozen (Dec 4 test, and [Safari-ai-agent #21](https://github.com/SearchingFool/Safari-ai-agent/pull/21)), but switching back within the 90 s wait completes the call (Dec 4: the page was off, Claude edited a character's notes after the user switched back). Whether Split View keeps an unfocused page running is untested.
- [ ] Can Claude's iPad app open a URL-mode elicitation ("Open Codex Magica"), so a call reaches a frozen page without the user switching by hand? Claude supports elicitation on paid plans ([changelog](https://claude.com/changelog/mcp-elicitation)); the iPad app is unconfirmed.
- [ ] Does Claude Code complete the OAuth sign-in against an `http://localhost` relay? The OAuth library accepts loopback `http` issuers, so this is checked at the M1 gate.
- [ ] Do Claude's clients follow an issuer with a path (`/s/<app>`) to its RFC 8414 metadata? The MCP spec requires it, and the M1 and M2 gates check it.
- [x] The setup script finds the Worker by name (`wrangler secret list --name`) and the KV namespace by title (`<name>-oauth`). Tested on Cloudflare Dec 4: first deploy, re-deploy, passphrase change, remove.
- [ ] Would other apps add Tabwire as an opt-in, and would any host a relay for their users?
- [ ] Are the @tabwire npm scope, the tabwire-mcp GitHub name and a domain such as tabwire.dev all free, and is the name clear as a trademark?

**Ideas set aside**

These were considered and don't look good now. They aren't planned for a later version; they're recorded so they aren't researched again from scratch.

- **Web Push to wake a paused page (Dec 4).** The idea: when no tab answers, the relay sends a push to the app installed on the Home Screen, and tapping the notification brings the page back so the call completes. Set aside because:
  - It wakes nothing by itself. The service worker can't run tools, since tools and data live in the page, so the user still taps and switches back to Claude, the same steps as a link elicitation.
  - Push on iOS works only for Home Screen web apps ([WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados)). They keep their storage apart from Safari, so the user enrolls again and an app that stores data in `localStorage` shows a different, empty data set.
  - Every app author would need a manifest, icons and a service worker, which goes against adding a few lines to a page.
  - The relay would need VAPID keys as another secret, payload encryption, a subscription store, and cleanup of expired subscriptions.
  - Open WebKit bugs make tapping the notification unreliable at focusing the right window or opening the right address ([252544](https://bugs.webkit.org/show_bug.cgi?id=252544), [259212](https://bugs.webkit.org/show_bug.cgi?id=259212)).
  - Every call to a paused page becomes a notification, and Focus modes can hide them.

  Worth reopening only if link elicitation doesn't work in Claude's iPad app and the 90 s wait still misses calls in everyday use.

## Sources

- [tab-mcp on Glama (README, version and compatibility status)](https://glama.ai/mcp/servers/ractive/tab-mcp)
- [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)
- [SDK v2: supporting the 2026-07-28 revision](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)
- [MCP 2026-07-28 changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog.md)
- [Workers OAuth Provider v1 changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)
- [Cloudflare: Durable Objects on the Workers Free plan](https://developers.cloudflare.com/changelog/2025-04-07-durable-objects-free-tier)
- [Cloudflare: Durable Objects pricing and free-plan limits](https://developers.cloudflare.com/durable-objects/platform/pricing)
- [Cloudflare: Durable Objects WebSocket hibernation](https://developers.cloudflare.com/durable-objects/api/websockets)
- [Cloudflare: Workers WebSocket limits](https://developers.cloudflare.com/workers/runtime-apis/websockets/index.md)
- [Claude docs: authentication for connectors](https://claude.com/docs/connectors/building/authentication)
- [Claude docs: connectors FAQ (timeouts, result size, mobile)](https://claude.com/docs/connectors/faq)
- [Claude Help Center: custom connectors (plans)](https://support.claude.com/en/articles/11175166-custom-connectors)
- [Claude Help Center: building custom connectors (callback URLs)](https://support.claude.com/en/articles/11503834)
- [Claude Help Center: remote MCP server submission guide](https://support.claude.com/en/articles/12922490)
- [Chrome: Local Network Access guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)
