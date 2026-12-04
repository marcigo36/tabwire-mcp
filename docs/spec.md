# Tabwire MCP design spec: let Claude see and edit any web app

Dec 4, 2026 · @Marton · Final, ready for implementation

This file is the source of truth. Decisions made along the way are recorded where they apply, with their date.

## Summary

Tabwire MCP lets an open browser tab expose its tools to Claude, with one connector per app. Each user runs their own relay on their own free Cloudflare account, set up with one command. Later, an app provider could host a relay for its users instead. Tabwire borrows ideas from tab-mcp but none of its code ([tab-mcp](https://glama.ai/mcp/servers/ractive/tab-mcp)).

There is no central service. The project publishes packages, a setup script and a tutorial, and never handles other people's requests, data or bills.

Three choices keep the code small:

- **The relay is the MCP server.** It runs version 2 of the official TypeScript SDK on Cloudflare Workers, so protocol updates come from the SDK rather than from our code ([SDK docs](https://ts.sdk.modelcontextprotocol.io/v2/)).
- **OAuth comes from a library.** Cloudflare's workers-oauth-provider v1 implements the 2026-07-28 authorization spec, including CIMD, and still serves DCR clients ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)).
- **The page speaks a tiny protocol.** It registers tools, keeps one WebSocket open and answers calls. It contains no MCP server.

**Goals (v1)**

- `@tabwire/page`, which registers tools, finds the user's relay, shows the connect dialog and asks for confirmation.
- `@tabwire/collections`, which generates tools from an app's own load, validate and save code, so any storage works.
- `@tabwire/relay` and the `npx tabwire-relay deploy` setup script. Setup needs a computer once, and everything after that works from an iPad.
- Claude Code, claude.ai, the desktop app and the iPad app all work.
- Local development with `wrangler dev`.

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
| Develop Codex Magica on localhost | App author | Claude Code | Run `wrangler dev` and point Claude Code at `http://localhost:8787/s/codex-magica/mcp`. |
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
 |  - calls the most recently active tab          |              |
 |  - caches the tools                            |              |
 +------------------------------------------------+              |
            ^  small JSON messages over wss                      |
            v                                                    v
 +---------------- Browser tabs, any device ----------------------------------+
 | Your app + @tabwire/page + @tabwire/collections                            |
 |  registers tools, enrolls with your passphrase, asks before risky calls    |
 |  generated tools call the app's own list, get, apply and save code         |
 +----------------------------------------------------------------------------+
            |  the app's own save code
            v
   The app's own storage: localStorage, IndexedDB, Firestore, a REST API,
   or none. Tabwire never touches it.
```

_Diagram: Tabwire architecture, hosted (solid) and local (wrangler dev) paths._

A tool call from Claude reaches the Worker that serves the app's address on the user's relay. The Worker checks the token, finds the app's Durable Object and forwards the call to the tab that was active most recently. The app then carries it out with its own code and storage. Under `wrangler dev`, the same Worker runs on localhost for Claude Code.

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
- **Holds one WebSocket to the relay.** Every open tab of the app connects, and each reports when it becomes active.
- **Shows the connect dialog.** It shows the app's connector address to add in Claude, whether the relay is reachable, and a Forget this browser button.
- **Asks before risky calls.** Tools marked `confirm: true` ask the user first, and "always allow for this client" is remembered in localStorage.
- **Translatable text.** All UI text sits in one table an app can translate, for example into Hungarian for Codex Magica.
- **React hook.** It includes a React hook, `useTabwire`.

| Generated tool | What it does | Asks in the page |
| --- | --- | --- |
| `list_characters` | Item summaries | No, read-only |
| `get_character` | One item, or only the requested `fields`, plus its version | No, read-only |
| `create_character` | Creates an item through the optional `create` | No, can be undone |
| `update_character` | Applies a JSON Patch against the version Claude read | No, can be undone |
| `delete_character` | Removes an item through the optional `remove` | Yes |
| `undo_last_change` | Restores the previous version of the last item changed, in any collection | No |

**Patch semantics**

- Claude sends an RFC 6902 JSON Patch together with the version it read. The helper applies it to a copy and passes the result to `apply`.
- If the version has changed in the meantime, the helper reports a conflict with the current version, and Claude reads the item again.
- Validation errors come back as structured messages that Claude can fix before resending.
- The helper keeps the last 20 versions of each item in memory. `undo_last_change` is registered once per page, however many collections it exposes, and undoes the most recent change in any of them. If that item has changed since, it reports a conflict; otherwise it sends the previous version back through `apply`.

**Size control**

- `get_<item>` accepts `fields`, a list of JSON Pointers, so Claude can read only part of a large item.
- Strings over 32 KB, such as data-URL portraits, are replaced with `{ "$omitted": "image/png, 812 KB" }` and can't be patched.
- Results stay under Claude's 25,000-token limit for a tool result ([Claude docs](https://claude.com/docs/connectors/faq)).

## What we take from tab-mcp

tab-mcp is the reference design. We read its protocol document and decision log, and copy none of its code. The table shows what we adopt and where we differ.

| Idea | tab-mcp | Tabwire |
| --- | --- | --- |
| One address per app, `/s/<app>/mcp` | Yes | Same |
| A page secret in localStorage, so reloads keep the same identity | Yes | An enrollment token issued by the relay instead |
| A pairing code shown in the page and typed on the relay's sign-in page | Yes | Not needed on a personal relay: the owner passphrase enrolls browsers and authorizes Claude |
| "Page not open" returned as a message the model can act on, after a short wait | Yes | Same, and `tools/list` still answers from a cache |
| Confirmation in the page for risky tools, and "always allow" per client | Yes | Same, through a simpler `confirm` flag |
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
| `hello` | Page to relay | Protocol version, app id, enrollment token, tool list, page title |
| `welcome` | Relay to page | Relay version, and whether the token is valid |
| `tools` | Page to relay | The new tool list after a change |
| `active` | Page to relay | This tab gained focus or became visible |
| `call` | Relay to page | Call id, tool name, arguments, and which client is calling |
| `result` | Page to relay | Call id and the MCP `CallToolResult` |

- The enrollment token travels only inside the encrypted socket, never in a URL. The relay stores only its hash.
- The relay closes any socket that lacks a valid enrollment token for its app. An enrollment is bound to the origin it was made for, and the relay checks it against the socket's `Origin` header, which page scripts can't forge.
- The relay validates tool arguments against the cached `inputSchema` before forwarding a call, using the SDK's Workers-safe validator. The page library therefore has no validator of its own.
- A heartbeat runs every 30 s through the Durable Object's automatic response, so idle pages cost almost nothing ([Cloudflare docs](https://developers.cloudflare.com/durable-objects/api/websockets)).
- Several tabs of one app may be connected at once, even on several devices. Calls go to the tab that sent active most recently.
- **Versions.** The relay has its own version number, which changes only when the Worker code changes. Newer relays stay compatible with older page libraries, so updating for one app never breaks another.
- **Limits.** Messages are capped at 4 MB, while Workers allow 32 MiB ([Cloudflare docs](https://developers.cloudflare.com/workers/runtime-apis/websockets/index.md)). Calls time out after 20 s by default, and a tool can raise that to 120 s.

## Tools Claude sees

Each app's connector shows that app's own tools. The relay serves them through SDK v2's `createMcpHandler`, which answers 2026-07-28 requests and, by default, 2025-era requests too ([guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)).

- **A stable list.** `tools/list` returns the tools the page last sent, in a fixed order, even while the tab is closed. Names come from the app's code, so the list changes only when the app does.
- **No tab open.** A call waits up to 10 s for the page to reconnect. After that it returns a normal result with a next step: "Codex Magica isn't open. Ask the user to open it and keep it in front, in split screen on a phone or iPad."
- **One connector per app, any device.** A Claude token belongs to the app, not to a page. Calls reach whichever enrolled tab was active last, on the Mac or the iPad, so switching devices never means re-pairing.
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

**Passphrase lockout.** Ten wrong passphrases within 15 minutes, on the enroll or the authorize page, lock both for the rest of that window.

**Which clients may sign in.** The authorize page accepts only Claude's `claude.ai` and `claude.com` callbacks and loopback redirects (Claude Code and other local clients). An operator can allow more redirect URIs in `ALLOWED_REDIRECT_URIS`. This stops a self-registered client from using the passphrase page to send tokens elsewhere.

**Revoking.** Forget this browser in the dialog removes one enrollment. Disconnecting in Claude removes Claude's grant. `npx tabwire-relay revoke` clears every enrollment and grant at once.

A provider-hosted relay serves users who don't know any passphrase, so it would pair each page with a code instead, as tab-mcp does. That design waits until provider mode is built.

**One issuer per app.** workers-oauth-provider fixes its list of resources when it is constructed, but apps appear at runtime. So each app is its own small authorization server, built per request: issuer `https://<relay>/s/<app>`, resource `https://<relay>/s/<app>/mcp`, with `/s/<app>/authorize`, `/s/<app>/oauth/token` and `/s/<app>/register` beneath it. All apps share one KV namespace. Every token's audience is a single app's resource, which is what ties a Claude token to an app.

**OAuth details.** workers-oauth-provider v1 publishes RFC 9728 metadata and answers requests without a token with a 401 that points to it. It rejects tokens issued for other resources, and supports both CIMD and DCR ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)). Claude uses CIMD when the metadata advertises it, and DCR otherwise ([Claude docs](https://claude.com/docs/connectors/building/authentication)). The allowed redirect URIs are Claude's `claude.ai` and `claude.com` callbacks ([help article](https://support.claude.com/en/articles/11503834)), plus Claude Code's loopback redirect.

## Local mode for Claude Code

`wrangler dev` runs the same Worker, Durable Objects and database on your own machine, so local and hosted mode share one codebase.

```sh
npx wrangler dev        # relay on http://localhost:8787
claude mcp add --transport http codex-magica http://localhost:8787/s/codex-magica/mcp
```

- **Page setting.** In development the page uses `relay: "http://localhost:8787"`.
- **Passphrase.** `wrangler dev` reads the owner passphrase from a git-ignored `.dev.vars` file instead of a Worker secret. The repo ships `.dev.vars.example` with `OWNER_PASSPHRASE=dev`.
- **What can reach it.** Only Claude Code on the same machine can. claude.ai and the iPad app connect from Anthropic's servers, so they need a deployed relay.
- **To verify.** Check that Claude Code completes the OAuth sign-in against `http://localhost`. If it doesn't, put a tunnel in front.
- **Public pages.** When a deployed page, such as one on GitHub Pages, connects to the local relay, Chrome asks once for permission to reach loopback ([Chrome LNA guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)).
- **From the iPad.** Use your deployed relay, or drive the Mac's Claude Code session through Remote Control.

## Setting up and updating a relay

A relay is one Worker with two Durable Object classes (`AppHub`, one per app, and `Owner`, a single instance for the passphrase lockout and the list of apps) and one KV namespace. A setup script deploys it to the user's own Cloudflare account. Setup needs a computer with Node.js once, and after that everything works from the iPad.

```sh
npx tabwire-relay deploy
```

**What the script does**

1. It opens the browser to log in to Cloudflare through Wrangler. A free account is enough.
2. It deploys the relay bundled in `@tabwire/relay`, including the Durable Object class and its migration history.
3. It creates the KV namespace for OAuth state, or finds the existing one by name.
4. On the first run only, it asks for the owner passphrase and stores it as a Worker secret.
5. It prints the relay address to paste into each app.

**Re-running is safe.** The script finds the existing Worker and KV namespace by name instead of creating new ones, so enrollments and grants survive. Secrets persist across deploys, and the Durable Object migrations ship inside the package, so they always run in order.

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
| Leaked enrollment or Claude token | A token ends up in a log | The relay stores only hashes. Forget this browser, disconnecting in Claude, or npx tabwire-relay revoke ends access. |
| Runaway edits | Claude loops on bad patches | Version checks, undo, and rate limits per app |
| Relay operator reads the data | Someone else's server sees your app data | A personal relay runs on the user's own account. A provider-hosted relay is run by the provider whose app holds the data anyway. Neither logs arguments or results. |

## Platform constraints

The biggest unknown is the iPad: how long Safari keeps a tab's socket alive in the background. The first milestone tests that on tab-mcp before any code is written.

| Surface | Constraint | Design response |
| --- | --- | --- |
| iPad Safari | Background tabs may be suspended, which drops the socket | Test in M0. Use Split View, reconnect as soon as the page is visible, and let the relay wait 10 s. |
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
- `packages/cli`: `tabwire-relay`, the setup script
- `examples/demo`: a plain HTML page with one collection, used by the tests and the tutorial
- `docs`: this spec and the tutorial

**What the relay stores**

- KV: OAuth clients, grants and tokens, managed by workers-oauth-provider.
- Durable Object SQLite: the cached tool list, the page title, and the hashes and origins of enrollments (`AppHub`); failed passphrase attempts and known app ids (`Owner`). Calls in progress live only in memory.
- A Worker secret (`OWNER_PASSPHRASE`): the owner passphrase.
- Nothing else. Tool arguments and results are never stored.

**Testing**

- Unit tests for the collections helper: applying patches, version conflicts, omitted fields and undo.
- Relay integration tests under `wrangler dev`, driving `/s/<app>/mcp` with the official SDK's client: a cached `tools/list`, calls to a connected test page, and the "page not open" result.
- One end-to-end test with Playwright: the demo page connects, and an SDK client calls one of its tools.
- Manual checks at each milestone gate: Claude Code against `wrangler dev`, then claude.ai and the iPad against a deployed relay.

## Milestones and open questions

Validate the idea on tab-mcp first, without writing any code. Then build the core locally, add the setup script and browser enrollment, and finally release.

| Milestone | Scope | Gate |
| --- | --- | --- |
| M0 · Validate | Try the tab-mcp demos with Claude on iPad. No code written. | An iPad edit works through tab-mcp |
| M1 · Local core | Page library, relay, collections helper under `wrangler dev` | Claude Code edits a character end to end |
| M2 · Own relay | Setup script, OAuth, enrollment, revoke | An iPad edit lands in Codex Magica |
| M3 · Release | npm packages, tutorial | A friend sets up a relay from the tutorial alone |
| After release (v2) | Provider-hosted relays · relay picker · MCP Apps view in chat · userscript for other sites | — |

There are no dates yet. Each milestone starts when the previous gate passes.

**Decided during implementation**

- [x] SDK v2 on Workers: `createMcpHandler(factory).fetch(request, { authInfo })` is a web-standard handler and runs as is. workers-oauth-provider's `OAuthResourceServer` checks the token and then calls it. The SDK lives in `@modelcontextprotocol/server` 2.x, not in `@modelcontextprotocol/sdk`.
- [x] Argument validation: the relay validates, the page doesn't. The collections helper still validates the patched item against the collection schema before calling `apply`.
- [x] The collections helper stays a separate package, so `@tabwire/page` has no runtime dependencies.
- [x] Calling the most recently active tab is enough for v1.

**Open questions**

- [ ] Does iPad Safari keep the socket alive long enough in Split View? M0 answers this.
- [ ] Does Claude Code complete the OAuth sign-in against an `http://localhost` relay? The OAuth library accepts loopback `http` issuers, so this is checked at the M1 gate.
- [ ] Do Claude's clients follow an issuer with a path (`/s/<app>`) to its RFC 8414 metadata? The MCP spec requires it, and the M1 and M2 gates check it.
- [ ] Can the setup script reliably find an existing Worker and KV namespace by name through Wrangler, or should it record their ids in the Worker's own settings? Settled in M2.
- [ ] Would other apps add Tabwire as an opt-in, and would any host a relay for their users?
- [ ] Are the @tabwire npm scope, the tabwire-mcp GitHub name and a domain such as tabwire.dev all free, and is the name clear as a trademark?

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
