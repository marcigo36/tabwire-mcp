# Tabwire MCP design spec: let any AI agent see and edit any web app

Started Dec 4, 2026 by Márton Dániel · Implemented, and updated with each decision

This file is the source of truth. Decisions made along the way are recorded where they apply, with their date.

## Summary

Tabwire MCP lets an open browser tab expose its tools to AI agents, with one MCP connector per app. It's built and tested with Claude first, but the relay is a standard MCP server with standard OAuth, so ChatGPT, VS Code, Codex and other MCP clients that identify themselves with a client metadata document can use it too (decided Dec 4: advertise it for any agent; Dec 6: CIMD only, see "No client registration"). Each user runs their own relay on their own free Cloudflare account, set up with one command. Later, an app provider could host a relay for its users instead. Tabwire borrows ideas from tab-mcp but none of its code ([tab-mcp](https://glama.ai/mcp/servers/ractive/tab-mcp)).

There is no central service. The project publishes packages, a setup script and a tutorial, and never handles other people's requests, data or bills.

Three choices keep the code small:

- **The relay is the MCP server.** It runs version 2 of the official TypeScript SDK on Cloudflare Workers, so protocol updates come from the SDK rather than from our code ([SDK docs](https://ts.sdk.modelcontextprotocol.io/v2/)).
- **OAuth comes from a library.** Cloudflare's workers-oauth-provider v1 implements the 2026-07-28 authorization spec, including CIMD; the relay turns its DCR off (decided Dec 6, below) ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)).
- **The page speaks a tiny protocol.** It registers tools, keeps one WebSocket open and answers calls. It contains no MCP server.

**Goals (v1)**

- `@tabwire/page`, which registers tools, finds the user's relay, and shows the connect dialog.
- `@tabwire/relay` and the `npx tabwire-relay deploy` setup script. Setup needs a computer once, and everything after that works from an iPad.
- claude.ai, the desktop app and the iPad app work; Claude Code should, but its full sign-in is untested (see Open questions). Other MCP clients work if they identify themselves with a client metadata document and the relay allows their sign-in address (see "No client registration" and "Which clients may sign in").
- Local development with `npx tabwire-relay dev`.

**Non-goals (v1)**

- A shared public relay, an app registry and a dashboard.
- A Deploy to Cloudflare button, and a fully browser-based installer (checked again Dec 11, see "Ideas set aside"). A Cloudflare sign-in could later replace the passphrase, see "Possible later" under Milestones.
- Sites without the library, mirroring tools into WebMCP, and browser extensions.
- Pairing through an app's own sign-in (OIDC). The owner passphrase is the only key.
- Storing or syncing app data, and clicking or reading the DOM.
- UI inside the chat through MCP Apps, planned for v2.
- A relay picker page that shares the relay address across apps. In v1, users paste it once per app and browser.
- Provider-hosted relays. They wait for the first app provider who asks, and the design leaves room for them (Dec 7: deferred again, and listed under What's next in the README).

## Users and scenarios

There are two roles. App authors add the library to their apps, and end users run their own relay and connect Claude to each app. Later, an app provider could take the end user's place by hosting a relay for its users.

| Scenario | Role | Where | Flow |
| --- | --- | --- | --- |
| Set up a relay | End user | A computer, once | Run `npx tabwire-relay deploy`, log in to Cloudflare, choose a passphrase, then paste the printed address into each app's connect dialog once. |
| Edit a MAGUS character in Codex Magica from an iPad | End user | Claude iPad app | Add the `…/s/codex-magica/mcp` connector of your own relay once on claude.ai. Safari and Claude sit side by side. Claude calls `update_character`, and Codex Magica validates and saves to Firestore. |
| Use someone else's app | End user | claude.ai or the iPad app | Needs the app to add `@tabwire/page` and its tools. The connector is `…/s/<app>/mcp` on your own relay. |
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
 | Your app + @tabwire/page                                                   |
 |  registers tools, enrolls with your passphrase, hears of each AI call      |
 |  the app's own tools run through its own load, validate and save code      |
 +----------------------------------------------------------------------------+
            |  the app's own save code
            v
   The app's own storage: localStorage, IndexedDB, Firestore, a REST API,
   or none. Tabwire never touches it.
```

_Diagram: Tabwire architecture, hosted (solid) and local (wrangler dev) paths._

A tool call from Claude reaches the Worker that serves the app's address on the user's relay. The Worker checks the token, finds the app's Durable Object and forwards the call to the one tab that holds the app's connection. The app then carries it out with its own code and storage. Under `wrangler dev`, the same Worker runs on localhost for Claude Code.

## Page library

The page side is one small package, `@tabwire/page`, with no runtime dependencies. It handles the connection and the UI. The tools are the app's own: it names each one, describes its arguments with a JSON Schema, and runs it through the same code its UI uses. Tabwire generates no tools (decided Dec 4: a generic helper for lists, patches and undo kept guessing at what each app means, and added more than it saved).

```ts
import { Tabwire } from "@tabwire/page";

// relay: "user" (the default) uses the relay address the user pastes in the connect dialog.
// An app provider that hosts a relay sets its address instead.
const tw = new Tabwire({ app: "codex-magica", relay: "user" });

tw.registerTool({
  name: "get_character",
  description: "Read one character",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  annotations: { readOnlyHint: true },
  execute: ({ id }) => store.byId(id),
});

tw.registerTool({
  name: "update_character",
  description: "Change some of a character's fields; the rest stay as they are",
  inputSchema: characterChangesSchema,       // JSON Schema 2020-12; the relay checks arguments against it
  execute: async ({ id, ...changes }) => {
    const next = { ...store.byId(id), ...changes };
    const errors = validateCharacter(next);  // the app's own rules
    if (errors.length) throw new Error(errors.join("; "));  // the AI gets the message and can fix it
    return saveCharacter(next);              // the app's normal save path
  },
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

- **Finds the relay.** With `relay: "user"`, the first Connect asks the user to paste their relay address, and the page remembers it in localStorage. Below the field, "No relay yet?" links to the setup guide on the website (`/setup`), or to the app's own page with `setupGuide` (`false` hides it). Decided Dec 7, from the release review: a user without a relay otherwise hit a dead end in the dialog. The link to Tabwire's guide carries the app's `title` option (`/setup?app=Recipe Box`), never `document.title`, which can hold the user's own data, such as an email address, and the guide names the app in its heading and steps (Dec 9): most readers come from an app's dialog, and seeing its name tells them they're in the right place. The name only changes text on the page.
- **Checks the relay version.** Each release states the minimum relay version it needs. If the relay reports an older version, the dialog says: "This app needs a newer relay. Next time you're at your computer, run `npx tabwire-relay@latest deploy`", with a copy button.
- **Enrolls the browser once.** The first Connect opens the relay's enroll page in a popup. The enrollment token it returns stays in localStorage, so reloads and new tabs connect without asking again.
- **Holds one WebSocket to the relay, in one tab at a time.** The app's connection belongs to one tab; calls go only there. A tab that connects on its own (on load, after a reload or a dropped socket) gets it only if it already holds it or no tab is connected. Otherwise its status is `in-use-elsewhere`, and the dialog offers **Use here**, which calls `tw.takeOver()`. Taking over is always deliberate: the other tab stays disconnected until someone takes it back, so two tabs never fight over the connection. An app that wants the connection to follow the user can call `takeOver()` itself, for example on focus or when an edit starts (decided Dec 4: predictable beats seamless). An app with its own one-tab rule starts with `autoConnect: false`, calls `takeOver()` in the tab its rule picks and `disconnect()` in the others. With `autoConnect: false` a tab stays `disconnected` until the app connects it, even when it gains focus. A `takeOver()` before the browser is enrolled only updates the status; the tab where the user then enrolls takes the connection (review, Dec 6).
- **Tells the app before every AI call.** `beforeAgentCall({ kind, name, args, client, readOnly, signal, callId })` runs before each call, ahead of the tool; `kind` is `tool`, `resource` (the page's own or an exposed MCP server's) or `prompt`. The app can show that an AI is working, close an open editor, or ask the user. Throwing refuses the call: the tool doesn't run and the agent gets the message, so it can tell the user what would help. `readOnly` is true for tools marked `readOnlyHint` and for every read. Its time counts against the call's timeout. There's no separate "agent is working" flag; an app that wants an indicator keeps it from this hook (decided Dec 4).
- **Shows the connect dialog.** Its first step says what connecting does before it asks for anything, and its Connected view says the AI can use the app while it's open in a tab (decided Dec 7, from a first-time-user review). It shows the app's connector address to add in Claude, whether the relay is reachable, and a Forget this browser button, which asks inside the dialog first (test report, Dec 6: `confirm()` froze the page and stalled AI calls for as long as it was open). It's light or dark like the page: the page's `color-scheme` (the property, or else the meta tag) when it names one (UI kits set it from their switch), otherwise the system's, which it also follows while open (decided Dec 6, from Codex Magica, which defaults to dark). Three CSS variables bring it closer to the app: `--tabwire-accent`, `--tabwire-font`, `--tabwire-radius`. An app that wants its own dialog builds it on the same public calls (`setRelay`, `startEnrollment`, `takeOver`, `connect`, `forgetBrowser`) and never opens the built-in one (decided Dec 6: a few tokens plus a headless path, the way Stripe, Clerk and RainbowKit do it; no `::part()`, which would freeze the dialog's insides). The relay's own pages don't take the app's styling, so the user can tell when they're on the relay.
- **Leaves approval to the AI client.** The library shows no prompts of its own before a call. Claude's connector settings already let the user set each tool to always allow, ask first, or blocked, and the tool's `annotations` (`readOnlyHint`, `destructiveHint`) inform those defaults. An app that wants its own prompt shows it in `beforeAgentCall` and raises the tool's `timeoutMs`; that's the app's choice, not the library's job (decided Dec 4).
- **Cleans up after itself.** `tw.destroy()` closes the connection and removes the dialog, listeners and timers, for apps that create and drop instances (React remounts, hot reload).
- **Translatable text.** All UI text sits in one table an app can translate, for example into Hungarian for Codex Magica.
- **React hooks.** It includes two: `useTabwire` for the state, `useTabwireTool` for a tool that lives with a component.

**Exposing an MCP server as is** (decided Dec 4). An app that already has an MCP server, written with the official SDK for stdio or HTTP, hands it to `exposeMcpServer(tw, server)` from `@tabwire/page/mcp`. Tabwire connects an SDK client to it in memory, registers its tools as Tabwire tools, and serves its resources, resource templates and prompts, re-reading its lists when it says they changed. Calls keep Tabwire's guarantees: at most once, `beforeAgentCall`, the time limit; the server's handlers get the call id under `_meta["io.tabwire/call-id"]`. The SDK (about 125 KB gzipped, with zod) is a peer dependency of that entry point only, so `@tabwire/page` itself stays dependency-free. `exposeMcpClient(tw, client)` takes a client already connected elsewhere (over stdio or HTTP), which is what a future bridge for home MCP servers would use. Tabwire owns that client: stopping closes it, and when its connection closes on its own, everything it offered is withdrawn at once rather than left to fail. Reconnecting is the caller's job: a new client, and `exposeMcpClient` again.

**Writing tools**

- **Arguments.** The relay validates arguments against `inputSchema` before the call reaches the page, so `execute` gets the shape it declared. Rules beyond the schema are the app's.
- **Results.** A tool returns a string, any JSON value (sent as `structuredContent` with a text copy), or a full MCP result. A thrown error goes back to the AI as the message, so it can fix the call and retry.
- **Size.** Claude caps a tool result at 25,000 tokens ([Claude docs](https://claude.com/docs/connectors/faq)). The page refuses a result over about 90,000 characters with a message asking the AI for less, so an app with large items should offer summaries and partial reads.
- **Annotations.** `readOnlyHint` and `destructiveHint` inform the AI client's approval defaults and the `readOnly` flag in `beforeAgentCall`.
- **Concurrent edits.** The AI may send calls in parallel, and the user may be editing at the same time. An app that cares checks a version, or changes only the fields the AI named, as the demo does.
- **Late writes.** Each call runs at most once and has a time limit, after which the tool's `signal` aborts. Tools pass it to `fetch` and check it before writing; an app that saves to a server can store the call's `callId` with the write to refuse duplicates (see "Each call runs at most once").
- **Undo.** Every AI write runs through the app's own code, so an app with an undo history gets AI changes into it, and the user undoes them like their own edits. An app that wants the AI to undo registers its own tool on that history.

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
| `hello` | Page to relay | Protocol version, app id, enrollment token, catalog (tools, resources, resource templates and prompts), page title, tab id, and whether to take the connection over |
| `welcome` | Relay to page | Relay version, and whether this tab got the connection; if not, why (`bad-token`, `in-use`, …). A relay deployed without its passphrase sends none and closes with 4503 instead: the page keeps its token and retries (decided Dec 7) |
| `catalog` | Page to relay | The new catalog after a change |
| `call` | Relay to page | An offer, not an order: call id, MCP method (`tools/call`, `resources/read` or `prompts/get`) and its params, which client is calling, and its timeout |
| `ack` | Page to relay | Call id and what the page knows of it: `new`, `running`, `refused` or `unknown` |
| `run` | Relay to page | Call id: go ahead. Sent at most once per id |
| `result` | Page to relay | Call id and the MCP result (a `CallToolResult` for tools), or for a read an error code and message |
| `cancel` | Relay to page | Call id: don't start it, or stop it |
| `forget` | Page to relay | Forget this browser: delete its enrollment |

- The enrollment token travels only inside the encrypted socket, never in a URL. The relay stores only an HMAC of it, keyed by the owner passphrase.
- The relay closes any socket that lacks a valid enrollment token for its app. An enrollment is bound to the origin it was made for, and the relay checks it against the socket's `Origin` header, which page scripts can't forge. (A program outside a browser can send any `Origin`, so the binding protects against other web pages, not against someone who copied the token itself.)
- Nothing is stored for an app until a valid hello or an enrollment: a stranger opening sockets for made-up app names leaves no Durable Object storage behind, and sockets that never say hello are closed by the next connection (review, Dec 4).
- The relay validates tool arguments against the cached `inputSchema` before forwarding a call, using the SDK's Workers-safe validator. The page library therefore has no validator of its own.
- A heartbeat runs every 30 s through the Durable Object's automatic response, so idle pages cost almost nothing ([Cloudflare docs](https://developers.cloudflare.com/durable-objects/api/websockets)).
- **One tab at a time.** The hub remembers which tab holds the app's connection (by its `tabId`) and sends calls only there. A `hello` without `takeOver` is accepted if it comes from that tab or if no tab is connected; otherwise the relay answers `in-use` and closes the socket (4423). A `hello` with `takeOver` always gets the connection: the previous tab's socket takes no new calls, finishes the ones it's running, then closes with 4409, and that page stays disconnected. The page sends `takeOver` only on a user's action (Use here, finishing enrollment, a new relay address) or the app's `takeOver()` call, never on its own reconnects; otherwise a frozen iPad tab coming back would silently take the connection from the computer in use. Browsers copy sessionStorage when duplicating a tab, so a duplicate starts with the same `tabId`; the tab that loses the connection takes a new one. The relay can't tell a duplicate from the same tab's own dead socket, so the original's socket closes at once rather than after its running call: if one was running, the AI is told it may or may not have taken effect. Accepted as rare (review, Dec 4).
- **Half-open sockets.** iPad Safari drops a background tab's socket without a close frame, so the relay can keep a dead socket that still looks open (first iPad test, Dec 4). Each tab sends a stable `tabId` in `hello`, and a reconnecting tab replaces its old socket. A socket that doesn't answer an offer within 4 s is closed, and the call waits for the tab to reconnect. The page pings on returning to the foreground and reconnects if no pong arrives within 3 s.
- **Each call runs at most once** (decided Dec 4, after reviewing gRPC deadlines, MQTT's exactly-once handshake, Stripe's idempotency keys and Kleppmann on paused processes). Exactly-once is impossible when a tab can freeze at any moment, so Tabwire never runs a call twice and tells the AI when the outcome is unknown. No clock is shared between relay and page.
  - The relay offers a call (`call`); the page answers `ack` and runs nothing yet. On `new`, the relay sends `run`, at most once per id, on the socket that acknowledged it, and only while the AI is still waiting. The page runs the call only if `run` arrives within 5 s of its `ack`, measured on its own clock (the larger of the wall-clock and monotonic elapsed times, so a device that slept errs towards refusing). A `run` that sat in a frozen tab is refused, so a call never starts after the AI was answered.
  - After a socket drops, the relay offers the same id again and the page's answer says what happened: the stored result, `running`, or `refused` (its `run` came late or never came; the relay may then start over with a new id). Once `run` has gone out, such an offer is marked `asking`: a page load that doesn't know the id (the tab reloaded) answers `unknown` and remembers it so, never `new` or `refused`, and the relay tells the AI the call may or may not have taken effect. Only the tab that got `run` is asked (review, Dec 4: without `asking`, a reloaded page that was slow to answer could later say `refused`, and the call ran twice).
  - When another tab takes over, offers to the old tab that haven't got their `run` are cancelled there and go to the new tab.
  - Before sending `run`, the relay checks that the call can still finish in time and that the tool's input schema is the one the arguments were checked against: a tool that changed while the call waited for the tab doesn't run, and the AI is told to list the tools again.
  - The relay waits at least 6 s after sending `run` before answering anything but a result, so no late start can follow its answer. It answers within 280 s in all cases, under Claude's 300 s request limit: `run` goes out only if the call's timeout and those 6 s still fit. The page remembers each call for 10 minutes from its last change, a running one included: the relay never asks about a call after 280 s, and a tool that never settles mustn't stay forever. A settled call keeps its answer but drops its arguments.
  - The page enforces each call's timeout itself, aborting the tool's `signal`, because the relay's `cancel` can be lost with its socket. A tool that ignores its signal can still write late; only the app's storage can stop that (a version check, or the `callId` every tool receives, stored with the write).
  - The AI client cancelling counts: 2025-era clients send `notifications/cancelled`, which arrives on a POST of its own and is routed to the call by grant (one sign-in; every Claude account shares Claude's client id) and JSON-RPC id, and is kept for 10 s if it arrives before its call; 2026-era clients close the request (needs the `enable_request_signal` compatibility flag). A call that hasn't got its `run` then never starts.
  - The answers the AI can get: the result; "didn't run" (never sent `run`, or the page refused it); or "may or may not have taken effect" (the tab that got `run` reloaded, never came back, or ran out of time).
- **Frozen pages.** iPad Safari freezes a page that's off screen, timers included, so the page can't keep its socket alive or reconnect until it's shown again (second iPad test, Dec 4: two calls answered, then the page went silent). The page reconnects on `visibilitychange`, `focus`, `pageshow` (back/forward cache) and `resume`, and a 5 s self-check that runs late reveals a freeze the page wasn't told about. A socket stuck in CONNECTING for 10 s is abandoned. Two in a row while the relay answers HTTP is WebKit bug 308073 ([bug](https://bugs.webkit.org/show_bug.cgi?id=308073)), which only a reload fixes: the dialog offers a Reload button, and a page that loses nothing on reload can set `reloadWhenStuck` (at most once per 5 minutes).
- **Versions.** The relay has its own version number, which changes only when the Worker code changes. Newer relays stay compatible with older page libraries, so updating for one app never breaks another.
- **Limits.** Messages are capped at 4 MB, while Workers allow 32 MiB ([Cloudflare docs](https://developers.cloudflare.com/workers/runtime-apis/websockets/index.md)). Calls time out after 20 s by default, and a tool can raise that to 120 s.

## Tools Claude sees

Each app's connector shows that app's own tools. The relay serves them through SDK v2's `createMcpHandler`, which answers 2026-07-28 requests and, by default, 2025-era requests too ([guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)).

- **A stable list.** `tools/list` returns the tools the page last sent, in a fixed order, even while the tab is closed. Names come from the app's code, so the list changes only when the app does.
- **Malformed entries are dropped one by one** (review, Dec 5): a tool, resource, template or prompt that fails MCP's own schema check (the SDK's `isSpecType`), a tool whose input schema the relay can't check, or one that requires tasks (not carried). AI clients check the whole list, so one bad entry would otherwise hide all of them.
- **Resources and prompts** (decided Dec 4). The relay lists them from its cache, so a server whose resources change with its data calls `sendResourceListChanged()` (MCP's own notice) to have the list read again; a list that fails to read keeps its last value. The whole catalog is limited to 1 MB; a larger one is refused at hello with `too-large`, and the dialog says the app offers too much. The page tries again when the app offers less (test report, Dec 6); a hello over the 4 MB message limit, which the relay closes without a welcome, counts as too large the same way. A catalog update the relay can't store while connected closes the socket; the page reconnects, and that hello gets the same answer. A page that exposes an MCP server (`exposeMcpServer`, below) also sends its resources, resource templates and prompts. The relay keeps them with the tools as the app's catalog and answers `resources/list`, `resources/templates/list` and `prompts/list` from it, even while the tab is closed. `resources/read` and `prompts/get` go to the tab like tool calls, through the same at-most-once delivery, and a failure comes back as a JSON-RPC error. The relay always declares resources and prompts, answering with empty lists when the page has none, so a client that saw them once never gets "method not found" when a list empties (decided Dec 4). A page offers resources itself with `tw.registerResource({ uri, name, read })`, without the SDK (decided Dec 5, from Codex Magica's first integration): fixed URIs only, no templates or prompts; `read` returns a string (text) or a value (JSON). A page resource hides an exposed server's resource with the same URI. Not every AI app lets the AI read resources on its own, so what the AI must know belongs in instructions or a read-only tool. The page's hello waits up to 5 s for an exposed server's first lists, so a call waiting for the tab doesn't find its tool missing; a client that takes long to connect is best exposed before the Tabwire connects (`autoConnect: false`, then `tw.connect()`). The adapter follows list changes that a server announces as notifications (2025-era); over a 2026-era connection, where they come only on a subscription, it doesn't. Caps: 200 tools, 500 resources, 100 templates, 200 prompts. Not carried: completions (dropped Dec 4: AI apps ask for them on every keystroke, which would eat the per-app rate limit, and support for them is unclear), sampling, elicitation, logging, progress, subscriptions and list-change notices to the AI client (it sees changes on its next list).
- **No tab open.** A call waits up to 90 s for the page to reconnect, long enough for the user to switch to Safari and back (`TAB_WAIT_SECONDS`, at most 240; Claude allows a call 300 s, while clients on the MCP SDK's default 60 s show their own timeout instead, which the test report of Dec 6 accepted). After that it returns a normal result with a next step: "Codex Magica isn't open, or the browser paused it… Ask the user to open Codex Magica in their browser, or switch back to it, then call again. If it's open in more than one tab, the user picks the tab to use with its Connect button."
- **Server instructions.** The MCP `instructions` tell Claude that the tools run in a browser tab, and to add one short note the first time it calls them in a conversation: if the page is open on a phone or tablet, switch to it and keep it on screen until Claude reports back. The note is the same on every device: Claude can't tell where the page runs, and on a computer it costs one sentence.
- **One connector per app, any device.** A Claude token belongs to the app, not to a page. Calls reach the tab that holds the connection, on the Mac or the iPad; Use here moves it, so switching devices never means re-pairing.
- **Instructions.** Guidance for the whole app (its data format, which tool to start with) goes into `new Tabwire({ instructions })`, sent to the AI when it connects; an exposed server's own instructions follow, at most 4,000 characters together. Guidance for one tool goes into its description.
- **Results.** Each result carries `structuredContent` plus a text copy of the JSON (shortened only past 40,000 characters, since some clients read only the text), and stays under 25,000 tokens.

## Enrolling browsers and authorizing Claude

Nobody needs an account with the Tabwire project. A personal relay has one owner, and the owner passphrase chosen during setup is the only key: it enrolls each browser and authorizes each Claude connector. An owner who lost it can get in with a code from the CLI instead (below).

**Enrolling a browser**, once per app and browser

1. The user taps Connect in the page. If the page doesn't know the relay address yet, it asks for it first.
2. The page opens the relay's enroll page in a popup. The popup learns the page's origin from a `postMessage` handshake, where the browser vouches for `event.origin`. It shows the app id and that origin, and asks for the owner passphrase.
3. The relay posts an enrollment token back to that exact origin, and the page keeps it in localStorage.

**Authorizing Claude**, once per app and Claude account

1. The connect dialog shows the app's connector address, for example `https://tabwire-relay.<name>.workers.dev/s/codex-magica/mcp`.
2. The user adds it in Claude under Settings > Connectors, on the web or in the desktop app. It then works in the iPad app too.
3. Claude starts the OAuth sign-in. The relay's authorize page shows the app, the client and where access goes, warns that a link from someone else could connect their account, and asks for the owner passphrase. Showing it stores nothing: the form posts back to the same address, the passphrase is checked first, and only then is the request read again and the authorization completed (review, Dec 4: an earlier version wrote a consent record to KV on every page view, which anyone could repeat, and listed the app's enrolled origins to anyone).
4. workers-oauth-provider issues a token tied to the app, not to a page, so it reaches the app's tabs on every enrolled device.

**A lost passphrase** (decided Dec 11, after the owner lost theirs while adding a second app). `npx tabwire-relay code` prints a code such as `k7qd-m2xp` that works in place of the passphrase on the enroll and authorize pages for 15 minutes, as often as needed, so one code covers connecting a browser and then an AI app. The Cloudflare login is the proof, as for `passphrase`, but nobody is signed out. The CLI writes the code only as a SHA-256 to the relay's KV namespace (`tabwire-code:<hash>`, through Wrangler, with a 15-minute TTL, so KV forgets it), and the `Owner` checks typed codes against KV within the same lockout as the passphrase, holding other requests back while KV answers (`blockConcurrencyWhile`), so a burst of guesses can't slip past the count. Codes have two groups of four from the passphrase's alphabet, about 40 bits, against at most ten guesses per 15 minutes; case, spaces and the dash don't matter. Both pages keep the code in a field of its own, shown by ticking "I lost my passphrase", which also hides the passphrase field (CSS only, so the authorize page stays script-free): in the passphrase field, a password manager would offer to save the code as the new passphrase. The box is sent with the form and decides which key is checked, whatever the other field holds: a password manager may fill an old passphrase in beside a code, and a field CSS hides is still sent (Dec 12 review: a first version used `<details>`, whose closed state isn't sent, so a code typed before switching back beat the right passphrase). A checkbox with one fixed label also reads the same to a screen reader in both states. The passphrase stays: it works without a computer, and changing it is what signs everyone out, codes included (decided Dec 12): the hash covers the id of the Worker version that's live with the code (the CLI reads it with `wrangler deployments status`, the `Owner` from its `version_metadata` binding). Changing a secret deploys a new version, so codes end at the moment the old passphrase does, however the passphrase was changed, with no KV deletes, whose propagation lags. Updating the relay ends codes too, and there's no code during a gradual deployment. The version id stays private (decided Dec 14, after a review): with it public, anyone able to write to the relay's KV could store a code of their own, and anyone able to read KV could find a live code by trying all 31⁸ within its 15 minutes. Without it, KV access alone gives no way in; reading the version id takes access to the Worker. The tests start the relay with a known id in its place. Relays take codes from version 2; on the computer that deployed it, `code` checks the relay's version first.

**Passphrase lockout.** Ten wrong passphrases or codes within 15 minutes, on the enroll or the authorize page, lock both for the rest of that window. A code that can't be one (the wrong length, or a letter no code has) is refused without counting, so typos while reading a code off a terminal don't use up tries (Dec 14 review). The count is global, not per IP: someone who knows the relay address can keep the owner from connecting new browsers or signing in new clients, but everything already connected keeps working. Kept that way for simplicity (review, Dec 4).

**Free-plan quotas.** The relay address isn't secret, and a few public endpoints cost something. KV is the tightest: the free plan allows 1,000 writes a day, and sign-ins and token refreshes need them. There's no client registration (below), which would need no passphrase and write to KV. The relay also keeps no KV copy of client metadata documents (`clientIdMetadataDocumentFallback: false`), which anyone could otherwise trigger. Client assertions (signed JWTs some clients sign in with) each need a replay record, which anyone could mint; the relay keeps those in the `Owner` Durable Object instead of KV, and checks and records each in one indexed step (review, Dec 4: an unindexed first version let a few thousand requests use up the account's daily Durable Object reads). Access tokens last 24 hours instead of one, so refreshes cost fewer writes; changing the passphrase still cuts access at once. Floods that use up a whole daily quota stop the relay for everyone until the next UTC day: 100,000 requests, or a few tens of thousands of token requests, each of which costs KV reads. That's the free plan's nature, and it never costs money (review, Dec 4).

**Which clients may sign in.** The owner types the passphrase on the relay's own page, so the risk is a client someone else runs that sends the token to their server. The relay therefore sends sign-ins only to a named list of known clients, to programs on the user's computer, and to addresses the owner adds (`packages/relay/src/redirects.ts`):

| Client | Redirect URIs |
| --- | --- |
| Claude | `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` |
| ChatGPT | `https://chatgpt.com/connector_platform_oauth_redirect` (when the issuer is identified per RFC 9207), otherwise `https://chatgpt.com/connector/oauth/<id>` ([OpenAI docs](https://developers.openai.com/plugins/build/auth?site_locale=en)) |
| VS Code | `https://vscode.dev/redirect`, `https://insiders.vscode.dev/redirect`, or loopback ([VS Code issue](https://github.com/microsoft/vscode/issues/278512)). vscode.dev forwards only to `vscode://` or loopback and refuses https targets (probed Dec 5), so the consent page treats it as a program on the computer. |
| Cursor (once it supports client metadata documents) | `cursor://anysphere.cursor-mcp/oauth/callback`, or loopback in newer versions ([forum](https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019)) |
| Local programs | `http://localhost`, `127.0.0.1` or `[::1]`, any port (RFC 8252): Claude Code, Codex and others |
| Anything else | The owner's `ALLOWED_REDIRECT_URIS` secret, comma-separated exact URIs |

Arbitrary custom URL schemes aren't allowed, because some forward to any website (`microsoft-edge:https://…`, Android `intent:`, `web+…` handlers that web pages register). The OAuth library is set to accept app schemes at all (`allowPrivateUseRedirectUris`), so Cursor's `cursor://` can work once Cursor supports client metadata documents; this list is the actual gate. The consent page's CSP `form-action` allows the redirect after the form is sent (browsers apply it to that redirect): the client's origin for `http`, its scheme for an app (`cursor:`), and `https:` for web clients, whose callbacks can redirect again: a fixed list had blocked `cursor://` in Chrome and Safari, and `[::1]` in Chrome (found in review, Dec 4). The consent page names the client and where access goes, and warns when it goes to a program on the computer. A wrong passphrase shows the same form again with the reason under the field, as the enroll page does. The passphrase field allows autofill, so a password manager can fill it; a page that tricks the owner into clicking Allow with the passphrase already filled could then connect someone else's client. The consent page's warning and the client name it shows are the defence, and the owner can always disconnect a client or change the passphrase (decided Dec 4: typing the passphrase on every sign-in costs more than this risk). The enroll page allows autofill for the same reason; there, the trick would enroll a page at another origin, and the page shows which origin it enrolls. Only Claude has been tried end to end; the other clients' addresses come from their docs and forums, and need a real sign-in before release.

**Old grants after a passphrase change.** The token endpoint checks the grant's passphrase stamp too (`tokenExchangeCallback`), so an old refresh token gets `invalid_grant`, the grant is revoked, and the client signs in again instead of refreshing into 401s. A malformed sign-in request is redirected back to the client only if `redirects.ts` accepts its address; otherwise the relay shows the error itself, so it can't be used as an open redirect.

**Revoking.** Forget this browser in the dialog removes one enrollment; the relay hears it on the tab's connection, so a tab that doesn't hold the connection only drops its own token. A passphrase change ends every enrollment, including a copied token in use elsewhere, and drops the sockets connected under the old passphrase at the next request. Disconnecting in Claude removes Claude's grant. Changing the passphrase (`npx tabwire-relay passphrase`) signs out everyone at once: enrollments are stored as HMACs keyed by the passphrase, and each client grant carries a stamp derived from it, so neither matches after the change. Each app's hub also notices the new passphrase and clears its old enrollments, so dead rows don't pile up. There's no separate revoke command and no admin endpoint (decided Dec 4: one lock, nothing else to manage). A lost device is out of scope.

A provider-hosted relay serves users who don't know any passphrase, so it would pair each page with a code instead, as tab-mcp does. That design waits until provider mode is built.

**One issuer per app.** workers-oauth-provider fixes its list of resources when it is constructed, but apps appear at runtime. So each app is its own small authorization server, built per request: issuer `https://<relay>/s/<app>`, resource `https://<relay>/s/<app>/mcp`, with `/s/<app>/authorize` and `/s/<app>/oauth/token` beneath it. All apps share one KV namespace. Every token's audience is a single app's resource, which is what ties a Claude token to an app.

**OAuth details.** workers-oauth-provider v1 publishes RFC 9728 metadata and answers requests without a token with a 401 that points to it. It rejects tokens issued for other resources ([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/)). Claude uses CIMD when the metadata advertises it ([Claude docs](https://claude.com/docs/connectors/building/authentication)).

**No client registration** (decided Dec 6, from the test report). AI apps sign in only with a client metadata document (CIMD): the client id is the address of a document the app hosts, which the relay fetches at `/authorize` and doesn't keep (`clientIdMetadataDocumentFallback: false`). Dynamic client registration (DCR) is off: it needed no passphrase and wrote to KV, so the relay had capped it at 100 a day, and the test report showed anyone could use that up and block new sign-ins every day. The 2026-07-28 MCP spec keeps DCR only for compatibility. Claude, Claude Code, ChatGPT, Codex and VS Code (1.106 and later) use CIMD when the relay advertises it with `none` among its token auth methods. On Dec 6 a deployed relay fetched and accepted the documents of Claude, Claude Code, ChatGPT, Codex and VS Code (the consent page opened for each); a full sign-in with each but Claude is still to do. Given up: Cursor until it supports CIMD (announced as planned), Gemini CLI and Mistral Le Chat, which only register (as of an Oct 27 survey of clients). A relay on the computer (`tabwire-relay dev`) gets 403 from chatgpt.com for Codex's document, so Codex works only with a deployed relay. If Cursor users ask before Cursor supports CIMD, a deploy option could turn DCR back on, with a per-network limit. The tests sign in as a client put in the local KV before the relay starts, where the library keeps pre-registered clients (`packages/relay/test/test-clients.mjs`). Claude's callbacks are documented in a [help article](https://support.claude.com/en/articles/11503834).

## Local mode for Claude Code

`npx tabwire-relay dev` runs the same bundled Worker, Durable Objects and database on your own machine under `wrangler dev`, so local and hosted mode share one codebase.

```sh
npx tabwire-relay dev   # relay on http://localhost:8787
claude mcp add --transport http codex-magica http://localhost:8787/s/codex-magica/mcp
```

- **Page setting.** In development the page uses `relay: "http://localhost:8787"`, and `debug: true` logs connection events and calls to the console.
- **Passphrase.** Generated on the first run, kept in `~/.config/tabwire/relays.json`, and printed at every start. State persists in `~/.config/tabwire/dev-state`, so enrollments survive restarts.
- **Working on the relay itself.** In this repo, `npm run dev:relay` runs it from source with live reload, reading the passphrase from a git-ignored `.dev.vars`.
- **What can reach it.** Only programs on the same machine can, such as Claude Code or VS Code (not Codex: chatgpt.com refuses its metadata document to a relay on the computer). claude.ai and the iPad app connect from Anthropic's servers, so they need a deployed relay.
- **To verify.** Check that Claude Code completes the OAuth sign-in against `http://localhost`. If it doesn't, put a tunnel in front.
- **Public pages.** When a deployed page, such as one on GitHub Pages, connects to the local relay, Chrome asks once for permission to reach loopback ([Chrome LNA guide](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)).
- **From the iPad.** Use your deployed relay, or drive the Mac's Claude Code session through Remote Control.

## Setting up and updating a relay

A relay is one Worker with two Durable Object classes (`AppHub`, one per app, and `Owner`, a single instance for the passphrase lockout) and one KV namespace. The `tabwire-relay` CLI deploys it to the user's own Cloudflare account. Setup needs a computer with Node.js once, and after that everything works from the iPad.

| Command | What it does |
| --- | --- |
| `npx tabwire-relay deploy` | Deploys the relay, or updates it to the CLI's version |
| `npx tabwire-relay dev` | Runs a relay on this computer (see local mode) |
| `npx tabwire-relay code` | Prints a code that works instead of the passphrase for 15 minutes, signing nobody out |
| `npx tabwire-relay passphrase` | Changes the owner passphrase, signing out every browser and Claude connection |
| `npx tabwire-relay remove` | Deletes the Worker and its KV namespace, after the user types the Worker's name |

`deploy`, `code`, `passphrase` and `remove` take `--name` (default `tabwire-relay`) and `--account` (or `CLOUDFLARE_ACCOUNT_ID`) for logins with several Cloudflare accounts. `dev` takes `--port`. The CLI needs Node.js 22.12, as Wrangler does.

**What deploy does**

1. It logs in to Cloudflare through Wrangler if needed, opening the browser. A free account is enough.
2. On the first run only, it asks for the owner passphrase (at least 10 characters), or generates one when the user presses Enter: four groups of four letters and digits, easy to type on an iPad. Without a terminal it reads `TABWIRE_PASSPHRASE` or generates one. (`passphrase` without a terminal requires `TABWIRE_PASSPHRASE`: generating one there would sign everyone out with the only copy in a log.)
3. It checks that a Worker of that name, if any, is a Tabwire relay, then finds the KV namespace `<name>-oauth` by title (asking first, or warning without a terminal, when one of that title exists without a relay), or creates it.
4. It deploys the relay bundled inside the CLI package (one minified file, uploaded without rebundling), with the passphrase as a secret in the same upload. A generated passphrase is printed the moment the upload succeeds, and also when the deploy fails or is stopped after the relay already has it, so it's never lost.
5. It waits until `/v1/info` answers, then prints the relay address and the next steps.

Every Wrangler command runs in an empty temporary folder, so a `wrangler` config or `.env` in the user's current folder can't change what it does. The CLI pins its Wrangler version, since it relies on Wrangler's output and its agent detection. A name already used by a Worker that isn't a Tabwire relay is refused, so `deploy --name api` can't replace someone's `api` Worker. Wrangler also never sees the environment variables that mark an AI coding agent: it would then act differently, for example registering the account's workers.dev subdomain under the name of the folder it runs in, without asking. Every Wrangler command also gets an explicit empty config, since Wrangler otherwise looks for one in parent folders.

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
| Prompt injection from page data | The text of a shared homebrew item tells Claude to delete every hero | Claude asks before connector tool calls unless the user turns that off, and an app marks its deletes destructive. An app can refuse calls in `beforeAgentCall`. Undo is the app's own, if it has one. |
| Look-alike site | evil.example names itself "Recipe Box" | The enroll page shows the verified origin, and only the owner passphrase enrolls a browser. |
| Someone finds a relay address | A connector address is shared by mistake | Without the owner passphrase, a stranger can neither enroll a page nor authorize Claude. Free-plan limits cap any abuse, and over a limit calls fail rather than costing money. |
| Leaked enrollment or Claude token, or a leaked passphrase | A token ends up in a log | The relay stores only keyed hashes. Forget this browser or disconnecting in Claude ends one; `npx tabwire-relay passphrase` ends them all. |
| Runaway edits | Claude loops on bad edits | The app's own validation and undo, and rate limits per app |
| Relay operator reads the data | Someone else's server sees your app data | A personal relay runs on the user's own account. A provider-hosted relay is run by the provider whose app holds the data anyway. Neither logs arguments or results. |

**Accepted risks** (decided Dec 5, after review rounds that kept adding defences against unlikely cases: "bulletproof but dead simple" weighs both)

- Sign-in and token refreshes fetch the AI app's client metadata document (cached as its host allows), with no stored copy to fall back on. While the host is down or refuses Cloudflare, that app's refreshes fail and its connector stops until the host is back. A last-good copy for known hosts would cost a few KV writes a day; not worth it yet (decided Dec 6, review).

- Forget this browser reaches the relay only from the tab holding the connection. A copied enrollment token in use elsewhere ends with a passphrase change.
- A catalog over 1 MB is refused, not trimmed: the app's developer offers fewer resources.
- `exposeMcpClient` doesn't follow list changes from a 2026-era server (they need a subscription); exposing it again picks them up.
- Anyone can mint client assertions; their replay records live in the Owner Durable Object (indexed, atomic), so a flood costs Durable Object writes, bounded by the plan's daily request limit like any flood.
- A tool that changes in the 50 ms before the relay hears about it can get a call with arguments checked against its previous schema.

## Platform constraints

The biggest unknown is the iPad: how long Safari keeps a tab's socket alive in the background. The first milestone tests that on tab-mcp before any code is written.

| Surface | Constraint | Design response |
| --- | --- | --- |
| iPad Safari | A page off screen is frozen within seconds to a minute: no JavaScript, no timers, and its socket dies without a close event. No web API lifts this. | Reconnect the moment the page is shown, wait 90 s for the user to switch, and tell Claude to ask for that. |
| Setup | Needs a computer with Node.js and a terminal | Done once. Using, enrolling and authorizing work from any device, and the page says when an update is needed. |
| Claude mobile apps | A connector must first be added on the web or in the desktop app | The onboarding text says so |
| claude.ai and Desktop | Connect from Anthropic's servers | Relays are deployed Workers with public HTTPS addresses |
| claude.ai and Desktop | Calls time out at 300 s, and results are capped at 25,000 tokens | The page refuses oversized results with a message asking for less; apps offer summaries and partial reads |
| Clients on the 2025 revisions | Expect the older protocol, and some register only through DCR | SDK v2 serves both revisions. Clients that only register (Cursor for now, Gemini CLI) can't sign in; see No client registration. |
| Browsers that block popups | The enroll popup can't open | It opens only from a tap on Connect, which browsers allow |
| Chrome | Public pages need permission to reach loopback | Use `wrangler dev` from localhost pages unless it's set up for others |
| Apps with a strict CSP | `connect-src` may block the relay | Personal relays live on `*.workers.dev`, so the setup docs tell authors to allow that, or their own relay's address |

## Build notes

These notes are for whoever implements the spec, so the first commits land in the right shape.

**Repository layout:** one npm workspace.

- `packages/page`: `@tabwire/page`
- `packages/relay`: `@tabwire/relay`, the Worker and its two Durable Objects
- `packages/cli`: `tabwire-relay`, the setup script. Its build bundles the relay into `relay/worker.js`, so `npx` needs nothing else.
- `examples/demo`: a plain HTML page with four tools of its own, used by the tests and as a working example
- `docs`: this spec, and the website GitHub Pages publishes from it (decided Dec 9: plain Jekyll, no build tool): a landing page for users (`index.html`), the setup guide (`setup.md`), one layout and stylesheet, and the images (`assets/`)

**What the relay stores**

- KV: OAuth grants and tokens, managed by workers-oauth-provider. Client metadata documents aren't stored. Codes from `tabwire-relay code`, as hashes, for 15 minutes.
- Durable Object SQLite: the cached tool list, the page title, and the keyed hashes and origins of enrollments (`AppHub`); failed passphrase attempts and client-assertion replay records (`Owner`). Calls in progress live only in memory.
- A Worker secret (`OWNER_PASSPHRASE`): the owner passphrase.
- Nothing else. Tool arguments and results are never stored.

**Testing**

- Relay integration tests under `wrangler dev`, driving `/s/<app>/mcp` with the official SDK's client: a cached `tools/list`, calls to a connected test page, the "page not open" result, resources and prompts (listed from the cache with the tab closed), an SDK `McpServer` exposed through `exposeMcpServer` in a real page library and called end to end, and a server in another process over stdio exposed through `exposeMcpClient`, withdrawn when that process exits.
- End-to-end tests with Playwright (`npm run test:e2e`), in Chrome and WebKit: the demo connects through the real dialog and passphrase popup to `tabwire-relay dev` (the bundle users download); an SDK client signs in and calls `level_up`, reads and patches, and the page shows each change; a reload reconnects on its own; a wrong passphrase is refused; Forget this browser makes the relay refuse the old token; `beforeAgentCall` refuses a write while the demo's "Let the AI make changes" is off; a second tab waits, takes over with Use here, and the first tab takes it back. The connect dialog's shadow root is open so tests and assistive tools can reach it (it never protected anything from the app's own scripts).
- Manual checks at each milestone gate: Claude Code against `wrangler dev`, then claude.ai and the iPad against a deployed relay.

## Milestones and open questions

Validate the idea on tab-mcp first, without writing any code. Then build the core locally, add the setup script and browser enrollment, and finally release.

| Milestone | Scope | Gate |
| --- | --- | --- |
| M0 · Validate | Try the tab-mcp demos with Claude on iPad. No code written. | An iPad edit works through tab-mcp |
| M1 · Local core | Page library and relay under `wrangler dev` | Claude Code edits a character end to end |
| M2 · Own relay | Setup script, OAuth, enrollment, passphrase change | An iPad edit lands in Codex Magica |
| M3 · Release | npm packages, tutorial (`docs/setup.md`, Dec 7), publishing from a GitHub release (`publish.yml`: trusted publishing, after an approval, Dec 9) | A friend sets up a relay from the tutorial alone |
| First after release | Codex Magica adds `@tabwire/page` from npm, like any other package (decided Dec 4) | Codex Magica works with the published package |
| After release (v2) | Provider-hosted relays · relay picker · MCP Apps view in chat · userscript for other sites · Cloudflare sign-in instead of the passphrase | — |

There are no dates yet. Each milestone starts when the previous gate passes.

**Decided during implementation**

- [x] SDK v2 on Workers: `createMcpHandler(factory).fetch(request, { authInfo })` is a web-standard handler and runs as is. workers-oauth-provider's `OAuthResourceServer` checks the token and then calls it. The SDK lives in `@modelcontextprotocol/server` 2.x, not in `@modelcontextprotocol/sdk`.
- [x] Argument validation: the relay validates, the page doesn't.
- [x] No generated tools. A collections helper (list, get, patch, delete and undo from the app's data functions) was built and removed: apps write their own tools (decided Dec 4).
- [x] One tab holds an app's connection; another tab takes it only when the user (or the app) asks. Replaced routing to the most recently active tab, which could silently send calls to a stale tab (decided Dec 4).
- [x] `beforeAgentCall` runs before every call, not once per burst (nobody can tell where a burst ends), and can refuse it. No separate "agent is working" flag (decided Dec 4).

**Open questions**

- [ ] Do Claude Code, ChatGPT, Codex and VS Code sign in and call tools end to end? The relay accepted their client metadata documents (Dec 6); a full sign-in is untested. Claude Code against `tabwire-relay dev` matters most: local development depends on it. Also check whether ChatGPT needs the RFC 9207 `iss` parameter from the authorization response.

- [x] iPad Safari: a page off screen is frozen (Dec 4 test, and [Safari-ai-agent #21](https://github.com/SearchingFool/Safari-ai-agent/pull/21)), but switching back within the 90 s wait completes the call (Dec 4: the page was off, Claude edited a character's notes after the user switched back). Whether Split View keeps an unfocused page running is untested.
- [ ] Can Claude's iPad app open a URL-mode elicitation ("Open Codex Magica"), so a call reaches a frozen page without the user switching by hand? Claude supports elicitation on paid plans ([changelog](https://claude.com/changelog/mcp-elicitation)); the iPad app is unconfirmed.
- [ ] Do Claude's clients follow an issuer with a path (`/s/<app>`) to its RFC 8414 metadata? The MCP spec requires it, and the M1 and M2 gates check it.
- [x] The setup script finds the Worker by name (`wrangler secret list --name`) and the KV namespace by title (`<name>-oauth`). Tested on Cloudflare Dec 4: first deploy, re-deploy, passphrase change, remove.
- [ ] Would other apps add Tabwire as an opt-in, and would any host a relay for their users?
- [ ] Names. The repository is `marcigo36/tabwire-mcp` (decided Dec 7). `@tabwire/page` and `tabwire-relay` were unclaimed on npm on Dec 7, but the `tabwire` npm organization must be created before the first publish. A domain such as tabwire.dev and a trademark check are still open.

**Possible later: Cloudflare sign-in instead of the passphrase** (researched Dec 11, not planned yet)

The owner proves who they are by signing in to Cloudflare, the account the relay already runs on, instead of typing a passphrase. Nothing else changes: setup still runs `npx tabwire-relay deploy`.

1. `deploy` records the owner's Cloudflare user id in the relay.
2. Where the relay asks for the passphrase today (enrolling a browser, the consent page for an AI app), it sends the owner to Cloudflare's sign-in with PKCE, keeping the verifier and a nonce itself.
3. Back on the relay, the owner confirms with a click. The relay exchanges the code at Cloudflare's token endpoint from the Worker (server to server, so CORS doesn't matter) and checks the identity token's signature, audience, nonce, and that its `sub` is the owner.

This replaces the passphrase model; it doesn't add a second one. The passphrase, its lockout and the passphrase stamps on grants go away. Brute force becomes Cloudflare's problem, and the trust boundary gets simpler: whoever controls the Cloudflare account could always redeploy the relay anyway. It also fits provider-hosted relays: there, the app's backend signs the identity token instead of Cloudflare, so a relay that checks "a signed token from a configured issuer, for an allowed `sub`" serves both, with one security model.

What Cloudflare offers (Dec 11):

- Since June 3, 2026, any account, Free included, can create OAuth clients, in the dashboard or through the API with the OAuth Clients Write permission ([changelog](https://developers.cloudflare.com/changelog/post/2026-06-03-public-oauth-clients/), [creating a client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)). Public clients use PKCE with S256 and no secret. Only the authorization code flow.
- It's a standard OpenID Connect provider (probed Dec 11): discovery at `https://dash.cloudflare.com/.well-known/openid-configuration`, keys at `/.well-known/jwks.json`, RS256 identity tokens, the `openid` scope, and `sub` as the only claim. Identity tokens can be checked with WebCrypto, no dependency.
- A client is private at first: only members of the account that owns it can authorize it. Making it public is permanent and needs a TXT record (`cloudflare_oauth_client_publisher=…`) on the domain of the client's URL, which `marcigo36.github.io` can't have.
- Users pick which accounts to grant on the consent screen and can revoke later ([authorizing an application](https://developers.cloudflare.com/fundamentals/oauth/authorizing-an-application/)).

**Pitfalls**

- **Which OAuth client.** Two shapes, both with a cost:
  - One public client for every relay. It needs a domain of the project's own, and its redirect URI must be fixed, so a static page on the project's site forwards the code to the relay it came from. That page can't use the code, because only the relay holds the PKCE verifier. But every relay then depends on the project's Cloudflare account and domain: if either lapses or the client is disabled, no relay can enroll a browser or sign in an AI app.
  - A private client per relay, created by `deploy` in the user's own account, with the relay itself as the redirect URI. There's no project domain, no forwarding page and nothing shared. But Wrangler's login can't create OAuth clients (its scopes don't include it, checked in Wrangler 4.171), so the first deploy would need one more permission: a pre-filled API token link, or a few clicks in the dashboard. `remove` would delete the client too.
- **At least one API scope.** A client must ask for at least one Cloudflare API permission, so the consent screen asks for account access just to sign in, and makes the owner pick an account. The relay should ask for the smallest read scope and revoke the access token as soon as it has read the identity token.
- **Cloudflare's pages cut the popup's link to the app.** `dash.cloudflare.com` sends `Cross-Origin-Opener-Policy: same-origin` (seen Dec 11 on its error, home and sign-up pages, though on bot-check responses). When the enroll popup passes through it, `window.opener` is gone for good, even after the popup comes back to the relay, so the relay can't `postMessage` the enrollment token back to the page. The handshake must change: the relay learns the page's origin before the popup leaves, and the page fetches the result with a secret of its own for that flow, the request's `Origin` vouched by the browser.
- **Silent approval.** With a live Cloudflare session and an earlier consent, the trip to Cloudflare can finish with no clicks. Today, typing the passphrase is what stops a link from someone else. The relay's own confirm page (the app, the origin or client, the warning) must always need a click, and never complete just because a sign-in came back.
- **Learning the owner's id.** Whether the Cloudflare API's user id (`GET /user`, which Wrangler's token can read) equals the OIDC `sub` is unknown. If not, `deploy` opens a claim link with a one-time code and the owner signs in once. Never "first sign-in wins": with a public client, anyone with a Cloudflare account could claim a fresh relay.
- **Accounts with several members.** A private client lets any member of the account sign in, so the check is always `sub`, never membership. Sharing a relay with a second person, which a passphrase allowed by telling them, would need a list of owners.
- **Sign-in friction on an iPad.** Claude's app runs the AI sign-in in its own browser sheet, which may not share Safari's cookies. Each new AI app sign-in could then mean a full Cloudflare login (password and an emailed code or a second factor) instead of an autofilled passphrase. Browsers enroll once each, so that part matters less.
- **Local mode and tests.** `tabwire-relay dev` on localhost needs a localhost redirect URI that Cloudflare accepts and a network connection, so it doesn't work offline. The tests can't log in to Cloudflare, so the issuer must be configurable and the tests run a fake one, which is also what provider mode needs.
- **Signing everyone out.** `npx tabwire-relay passphrase` goes away. Its replacement is a new stamp on the relay, from a CLI command behind Wrangler's login, as today.
- **A recovery path.** If Cloudflare's sign-in is down or changes, nothing already connected stops, but nothing new can connect. `npx tabwire-relay code` (Dec 11), behind Wrangler's login, already covers that and the forks' case, and can stay as it is.
- **A young feature.** Self-managed clients are six months old (Dec 11). The OpenID setup is standard, but the scope list, consent screen and token lifetimes may still change.

**Spike first.** Half a day with a private client on the owner's own account, no domain needed:

- [ ] Can a client ask for `openid` alone, and if not, which is the smallest scope?
- [ ] Does the identity token's `sub` equal the API's user id, and does it carry the nonce?
- [ ] Does Cloudflare accept `http://localhost` redirect URIs?
- [ ] Does the enroll popup lose `window.opener` in Chrome and Safari?
- [ ] Does Cloudflare ask for consent again on a second sign-in, and do `prompt=login` and `max_age` work?
- [ ] Does Claude's iPad app share the Safari session during a connector sign-in?
- [ ] Can an API token with OAuth Clients Write create a private client from the CLI?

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

- **A one-window installer (Dec 11).** The idea: the connect dialog opens a window where the user signs in to Cloudflare, or signs up, and the relay is deployed and connected with no terminal. Set aside because:
  - A browser can't deploy by itself: `api.cloudflare.com` sends no CORS headers (probed Dec 11: `OPTIONS` got 400, a `GET` with an `Origin` got 403 without `Access-Control-Allow-Origin`). It would need an installer server run by the project, holding each user's Cloudflare access for the deploy, which breaks "the project runs no servers" and is worth attacking.
  - The Deploy to Cloudflare button doesn't fit: it clones the repo into the user's GitHub or GitLab account and builds it there, needs the Worker's folder self-contained with its own dependencies, has the user type secrets into Cloudflare's form, can't send the user back or prefill anything, and leaves updates to syncing the clone ([docs](https://developers.cloudflare.com/workers/platform/deploy-buttons/)).
  - It does nothing for provider-hosted relays, whose users deploy nothing. They are the other way to skip setup.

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
