# @tabwire/page

**Let any AI agent use your web app.** Your app registers tools, the user presses **Connect** once, and their AI can call them, on any device: Claude, ChatGPT, VS Code, Claude Code, Codex ([which ones](https://github.com/marcigo36/tabwire-mcp#works-with)). Calls go through the user's own [Tabwire relay](https://github.com/marcigo36/tabwire-mcp/tree/HEAD/packages/cli).

No dependencies. Works with any framework, and includes React hooks.

```sh
npm install @tabwire/page
```

[Quick start](#quick-start) · [Writing good tools](#writing-good-tools) · [Options](#new-tabwireoptions) · [Tools](#tools) · [Instructions and resources](#instructions-and-resources) · [MCP servers](#already-have-an-mcp-server) · [Before each AI call](#before-each-ai-call) · [Connection state](#connection-state) · [Several tabs](#several-tabs) · [React](#react) · [Look](#look) · [Translating](#translating) · [Content Security Policy](#content-security-policy) · [Phones and tablets](#phones-and-tablets)

## Quick start

```ts
import { Tabwire } from "@tabwire/page";

const tabwire = new Tabwire({ app: "recipe-box", title: "Recipe Box" });

tabwire.registerTool({
  name: "add_recipe",
  description: "Add a recipe to the user's recipe box.",
  inputSchema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  },
  execute: ({ title }) => recipes.add({ title }),
});

document.querySelector("#connect")?.addEventListener("click", () => tabwire.openConnectDialog());
```

The connect dialog does the rest. It asks for the user's relay address, connects this browser with their owner passphrase, and shows the MCP address they add to their AI app. Users without a relay yet follow its link to the [setup guide](https://marcigo36.github.io/tabwire-mcp/setup), which takes them through it all.

## Writing good tools

The AI reads your tool's name, description and schema, and nothing else. A few habits make a big difference:

- **Say what it's for, in one or two sentences.** Mention limits and units: "Levels run from 1 to 20."
- **Use a precise schema.** `required`, `enum`, `minimum` and `maximum` all help, and the relay rejects arguments that don't match before your code runs.
- **Return something useful.** The new state, an id, or a short confirmation. Keep results small: anything over about 90,000 characters is refused.
- **Throw on failure, with a message the AI can act on.** `throw new Error("no character called Ayla")` reaches it as an error result, and it can retry.
- **Respect `signal`.** Each call runs at most once, and has a time limit. When it's up (or the AI gives up), `context.signal` aborts. Pass it to `fetch`, and check it right before you write: a write after it fired may land after the AI was told the call may not have taken effect.
- **Saving to a server? Store `callId`.** `context.callId` is unique per call and never runs twice. Saved with the write, it lets your server refuse a duplicate, even across a page reload.
- **Mark what's risky.** `annotations: { destructiveHint: true }` tells the AI a tool can't be taken back, and `readOnlyHint: true` that it only reads. AI apps and their users' settings use these to decide when to ask before a call. Tabwire itself shows no prompts.

## `new Tabwire(options)`

| Option | Default | |
| --- | --- | --- |
| `app` | required | Your app's id: lowercase letters, digits and dashes. It becomes the connector address `/s/<app>/mcp`, so keep it stable. |
| `instructions` | | Told to the AI when it connects: your data format, which tool to start with. See [Instructions and resources](#instructions-and-resources). |
| `title` | `document.title`, or else `app` | The name the AI uses for your app, as in "Recipe Box isn't open". Set it, and the setup guide names your app too. |
| `relay` | `"user"` | `"user"` asks the user for their relay address in the connect dialog. Pass an address to fix it, for example `"http://localhost:8787"` in development. |
| `setupGuide` | the [setup guide](https://marcigo36.github.io/tabwire-mcp/setup) | Where the dialog's "No relay yet?" link goes. The setup guide names your app if you set `title`. Pass your own help page, or `false` to hide it. |
| `debug` | `false` | Logs connection events and every call, with arguments and results, to the console. |
| `strings` | English | Replaces any text in the dialog. See [Translating](#translating). |
| `storage` | `localStorage` | Where the relay address and this browser's token are kept. |
| `autoConnect` | `true` | Connect on page load when this browser is already connected. With `false`, an already connected browser's status is `disconnected` until you call `connect()` or `takeOver()`. |
| `beforeAgentCall` | | Runs before every AI call; throw to refuse it. See [Before each AI call](#before-each-ai-call). |
| `reloadWhenStuck` | `false` | Reload the page when the browser can't open a connection at all, a WebKit bug after waking from the background. Only for pages that lose nothing on reload. |

## Tools

```ts
const remove = tabwire.registerTool({
  name: "level_up",                     // letters, digits, _ . -
  title: "Level up",                    // optional, shown in the AI app's UI
  description: "Level a character up by one.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  outputSchema: { /* optional JSON Schema of structuredContent */ },
  annotations: { readOnlyHint: false, destructiveHint: false },
  timeoutMs: 20_000,                    // optional, up to 120 000
  execute: async ({ id }, { client, signal }) => {
    // client.name: the AI client making the call, such as "Claude"
    // signal: aborted if the relay gives up on the call
    return levelUp(id);
  },
});

remove(); // unregisters it again
```

Tools can come and go at any time. The relay always has the current list, and the AI keeps seeing it while the tab is closed.

The `Args` type of `execute` isn't inferred from `inputSchema`: pass it yourself (`registerTool<{ id: string }>`). If you'd rather declare arguments once, write the tools with zod in an MCP server and [expose it](#already-have-an-mcp-server).

**What `execute` can return**

| You return | The AI gets |
| --- | --- |
| a string | that text |
| an object | the JSON as text (shortened only past 40,000 characters), and as `structuredContent` |
| an array, number or boolean | the JSON as text, in full; with an `outputSchema`, also as `structuredContent` (the text then shortened) |
| nothing | "Done." |
| a full MCP `CallToolResult` | that result, unchanged |
| a thrown error | an error result: "The app reported an error: …" |

`tabwire.callTool(name, args)` runs a tool directly, without the relay. It's handy in your own tests. With `{ asAgent: true }` your `beforeAgentCall` runs first, as for a call from an AI, so you can test your guards; a refusal comes back as an error result. The arguments aren't checked against `inputSchema` (the relay does that), and `client` sets who the call claims to come from (default `Local`).

## Instructions and resources

What the AI should know before its first call, such as how your data is laid out, goes in `instructions`. AI apps that support MCP instructions read them when they connect (up to 4,000 characters, shared with an [exposed MCP server](#already-have-an-mcp-server)'s own, which follow yours):

```ts
const tabwire = new Tabwire({
  app: "recipe-box",
  instructions: "Quantities are metric. Call list_recipes first; recipe ids are stable.",
});
```

Resources are documents the user (and in some AI apps, the AI) can read:

```ts
tabwire.registerResource({
  uri: "recipes://format",
  name: "format",
  description: "How recipes are structured",
  mimeType: "text/markdown",
  read: () => formatGuide,          // a string is sent as text, anything else as JSON
});
```

`registerResource` returns a function that removes the resource. Many AI apps let only the user attach resources, so if the AI must read something, put it in `instructions` or a read-only tool. For resource templates and prompts, [expose an MCP server](#already-have-an-mcp-server).

## Already have an MCP server?

Expose it as is. Write it with the official SDK, the way you would for stdio or HTTP, and hand it to Tabwire:

```ts
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { exposeMcpServer } from "@tabwire/page/mcp";
import { z } from "zod";

const server = new McpServer({ name: "recipes", version: "1.0.0" });
server.registerTool("add_recipe", { description: "Add a recipe", inputSchema: { title: z.string() } }, ({ title }) => addRecipe(title));
server.registerResource("recipe", new ResourceTemplate("recipe://{id}", { list: listRecipes }), {}, readRecipe);

const stop = await exposeMcpServer(tabwire, server);
```

Tabwire connects to the server in memory and serves its **tools, resources, resource templates and prompts**, following its list changes. Calls still go through Tabwire: each runs at most once, `beforeAgentCall` sees it, and the time limit holds (`exposeMcpServer(tabwire, server, { timeoutMs })` sets it for the server's tools, reads and prompts). The relay lists resources from its cache, so when your resources change with your data, call `server.sendResourceListChanged()`, as MCP expects. Tool `_meta` (MCP Apps' UI link), `icons` and `execution` pass through. The server's handlers find Tabwire's call id under `_meta["io.tabwire/call-id"]` (`CALL_ID_META_KEY`). Completions, sampling, elicitation, logging and progress updates aren't carried. The MCP SDK and zod add about 125 KB (gzipped) to your bundle; without `exposeMcpServer`, the library needs neither.

The MCP SDK is needed only for this entry point: install `@modelcontextprotocol/client` (and the server package you build with). `exposeMcpClient(tabwire, client)` does the same for a client already connected to a server elsewhere, over stdio or HTTP. Tabwire then owns the client: stopping closes it, and if its connection closes on its own, the server's tools and resources are withdrawn at once. To reconnect, connect a new client and call `exposeMcpClient` again. Tools registered with `registerTool` and an exposed server can live side by side; one MCP server per page.

## Before each AI call

`beforeAgentCall` runs before every call from an AI, ahead of the tool, and before every resource read and prompt. Use it to show that an AI is working, close an open editor, or ask the user. Throw to refuse the call: the tool doesn't run, and the AI gets your message, so say why and what would help. To ask the user, show your own dialog and wait for it; don't use `confirm()`, which blocks the page so it can't answer the relay, and other calls then reconnect.

```ts
const tabwire = new Tabwire({
  app: "recipes",
  beforeAgentCall: ({ kind, name, client, readOnly }) => {
    showBadge(`${client.name} is working…`);
    if (!readOnly && editorIsOpen()) {
      throw new Error("The user is editing a recipe. Ask them to close the editor, then try again.");
    }
  },
});
```

`kind` is `"tool"`, `"resource"` or `"prompt"`, and `name` the tool or prompt name, or the resource URI. `readOnly` is true for reads: tools marked `annotations: { readOnlyHint: true }`, and every non-tool call; treat any other tool as a change. Time spent here counts against the call's timeout (20 s by default), so if you ask the user, raise the tool's `timeoutMs`. If the call times out while you're asking, `signal` is aborted and the tool doesn't run, even if the user then says yes.

## Connection state

```ts
import type { TabwireState } from "@tabwire/page";

const label = ({ status }: TabwireState) => (status === "connected" ? "AI connected" : status === "in-use-elsewhere" ? "AI in another tab" : "Connect AI");
button.textContent = label(tabwire.getState());
tabwire.subscribe((state) => (button.textContent = label(state)));
```

`subscribe` calls you on each change, not with the current state, so read `getState()` first.

| `status` | Meaning |
| --- | --- |
| `needs-relay` | No relay address yet |
| `needs-enrollment` | This browser isn't connected to the relay yet |
| `enrolling` | The passphrase window is open |
| `connecting` | Connecting, or reconnecting after the network dropped |
| `connected` | Ready. `connector` holds the MCP address to add to an AI app. |
| `unreachable` | The relay isn't answering. Retrying. |
| `in-use-elsewhere` | Another tab or browser has this app's connection. The dialog offers **Use here**. |
| `relay-outdated` | The relay is older than this library needs. The dialog shows the update command, and checks again when it's opened. |
| `disconnected` | Your app called `disconnect()`, or created the Tabwire with `autoConnect: false` in a connected browser and hasn't connected yet. `connect()` or `takeOver()` connects. |

`notice` adds a detail for the dialog: `"stuck"` (a reload helps, an iOS Safari bug), `"rejected"` (the relay no longer knows this browser), `"popup-blocked"`, or `"too-large"` with `unreachable` (your tools, resources and prompts are over the 1 MB the relay keeps; it connects again by itself when you remove some).

`openConnectDialog()` opens the dialog, from a button or from your own code. The passphrase window it opens is a popup, which browsers allow only from a tap, so it opens from the dialog's own Connect button.

`destroy()` disconnects and removes everything the instance added to the page. Call it if you create a `Tabwire` somewhere that can go away, like a component.

## Several tabs

An app's connection belongs to one tab at a time, and AI calls go only there, so the user always knows which tab the AI is working in. A tab opened later doesn't take it: its status is `in-use-elsewhere`, and the dialog's **Use here** button moves the connection with `takeOver()`. The tab that loses it stays disconnected until someone moves it back, so tabs never fight over it.

If you'd rather the connection follow the user, call `tabwire.takeOver()` yourself, for example when the tab gains focus or an edit starts. Reconnects after a reload or a network drop keep the connection in the same tab without asking.

**Your app already has a one-tab rule?** Let it decide: create the Tabwire with `autoConnect: false`, then call `takeOver()` in the tab your rule picks and `disconnect()` in the others.

```ts
const tabwire = new Tabwire({ app: "recipe-box", autoConnect: false });
myTabLock.onChange((isMine) => (isMine ? tabwire.takeOver() : tabwire.disconnect()));
```

If the browser isn't connected to the relay yet, `takeOver()` only updates the status (`needs-relay` or `needs-enrollment`). The tab where the user then connects the browser takes the connection, since the user is in it. Your other tabs see the new connection on their next `takeOver()` or `connect()`, or on reload.

## React

```tsx
import { useTabwire, useTabwireTool } from "@tabwire/page/react";

function ConnectButton() {
  const { status } = useTabwire(tabwire);
  return <button onClick={() => tabwire.openConnectDialog()}>{status === "connected" ? "AI connected" : "Connect AI"}</button>;
}

function RecipeList({ recipes }) {
  useTabwireTool(tabwire, {
    name: "count_recipes",
    description: "How many recipes the user has.",
    annotations: { readOnlyHint: true },
    execute: () => recipes.length, // always sees the latest props
  });
  // …
}
```

Tool names are per page: if two mounted components register the same name, the later one wins, and unmounting it removes the tool. Register each tool in one place.

Tools registered after the page connects reach the relay a moment later. If they mount late (after data loads, say), a reload can briefly offer fewer tools, and a call waiting for the tab may be told its tool is gone and to list the tools again. To avoid that, create the Tabwire with `autoConnect: false` and call `tabwire.connect()` once your tools are registered.

## Look

The dialog is light or dark like your page. It reads the page's [`color-scheme`](https://developer.mozilla.org/en-US/docs/Web/CSS/color-scheme) (the CSS property, or else the `<meta name="color-scheme">` tag) each time it opens: `dark` or `light` there wins, and with `light dark` or none it follows the system. Chakra, and MUI with CSS theme variables or `<CssBaseline enableColorScheme />`, already set it from their switch. If your app has a switch that doesn't, set it in both modes:

```css
:root { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark; } /* your switch's selector */
```

That also gives your own scrollbars and form fields the right colours.

To bring the dialog closer to your app, set any of three CSS variables in your own stylesheet:

```css
tabwire-dialog {
  --tabwire-accent: #0f766e;        /* default: indigo */
  --tabwire-font: "Inter", sans-serif; /* default: the system font */
  --tabwire-radius: 6px;            /* buttons and fields, default 12px; the dialog's other corners scale with it */
}
```

In dark mode the main button is white, and the accent colours only the status mark and focus rings. A dark brand colour makes those rings hard to see there, so set a lighter accent for dark mode: under your switch's selector (`:root[data-theme="dark"] tabwire-dialog { --tabwire-accent: #5eead4; }`), or inside `@media (prefers-color-scheme: dark)` if your app simply follows the system. In light mode the main button has white text on the accent, so a pale accent won't work. The dialog doesn't load fonts, so `--tabwire-font` should name one your page already loads. These variables don't reach the passphrase window and the consent page: those belong to the relay, so the user can tell they're on it, not on your app.

### Your own dialog

If the dialog doesn't fit your app, build your own from the same calls it uses. Don't call `openConnectDialog()`, and the built-in dialog never appears. Show one view per [`status`](#connection-state):

| `status` | Show | Call |
| --- | --- | --- |
| `needs-relay` | A field for the relay address | `await tabwire.setRelay(input)`. It resolves to `"invalid"`, `"unreachable"` or `"not-a-relay"` to show as an error, or `undefined` once saved. |
| `needs-enrollment`, `enrolling` | A Connect button (busy while `enrolling`). `notice: "rejected"` means the relay no longer knows this browser. | `tabwire.startEnrollment()`, straight from the click handler: it opens the relay's passphrase window, and browsers block a popup opened later. `notice: "popup-blocked"` means it was blocked. |
| `connecting` | Progress | With `notice: "stuck"`, offer to reload the page. |
| `connected` | `connector`, with a copy button, and how to add it to an AI app | `tabwire.forgetBrowser()` disconnects this browser from the relay. |
| `in-use-elsewhere` | That another tab has the connection | `tabwire.takeOver()` |
| `unreachable`, `relay-outdated`, `disconnected` | The problem, with a retry | `tabwire.connect()`. Not with `notice: "too-large"`: retrying can't help until the app offers less. |

`tabwire.relay` is the saved relay address, and `tabwire.clearRelay()` asks for a new one (not when you passed `relay`: then `relayIsFixed` is true). `tabwire.strings` holds the default texts, if you want to reuse them.

## Translating

Every piece of UI text lives in one table. Override any of it:

```ts
new Tabwire({
  app: "codex-magica",
  strings: { dialogTitle: "MI csatlakoztatása", enrollButton: "Böngésző csatlakoztatása" },
});
```

The keys and English defaults are in [`src/strings.ts`](https://github.com/marcigo36/tabwire-mcp/blob/HEAD/packages/page/src/strings.ts). `noResult`, `failed`, `refused` and `tooLarge` aren't shown to the user: they're sent to the AI as tool results, so there's usually no need to translate them.

## Content Security Policy

The connect dialog's styles use a constructed stylesheet, so a strict `style-src` doesn't affect them. If your app sets `connect-src`, allow the relay. Personal relays run on `workers.dev`:

```
connect-src 'self' https://*.workers.dev wss://*.workers.dev;
```

In development, add `http://localhost:8787 ws://localhost:8787`.

If your app sends `Cross-Origin-Opener-Policy`, use `same-origin-allow-popups`. With `same-origin` (helmet's default, for example), the passphrase window loses its link to your page and can't hand back the connection.

## Phones and tablets

iOS and iPadOS pause a tab soon after it leaves the screen, and no web API can keep it running. So:

- A call waits up to 90 seconds for the tab to come back, and the page reconnects the moment it's shown again. In practice: ask your AI, switch to your app, and the call lands.
- The first time the AI uses your app's tools in a conversation, it's asked to tell the user to keep the app open on screen until it reports back.
- If the tab doesn't come back in time, the AI is told the app isn't open, and asks the user to switch to it.
- An AI app that gives up on a call sooner shows its own timeout message instead. Claude allows 300 seconds; clients built on the MCP SDK's defaults allow 60.

On a computer, background tabs keep working.
