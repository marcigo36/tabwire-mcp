# @tabwire/page

Let any AI agent use your web app's tools. Your app registers tools, the user presses **Connect** once, and their AI can call them: Claude, ChatGPT, Cursor, VS Code, Claude Code or any other MCP client, on any device. Calls go through the user's own [Tabwire relay](../cli).

No runtime dependencies. Works with any framework, and includes React hooks.

```sh
npm install @tabwire/page
```

## Quick start

```ts
import { Tabwire } from "@tabwire/page";

const tabwire = new Tabwire({ app: "recipe-box" });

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

document.querySelector("#connect").addEventListener("click", () => tabwire.openConnectDialog());
```

The connect dialog does the rest. It asks for the relay address, connects this browser with the owner passphrase, and shows the MCP address the user adds to their AI app.

## Writing good tools

The AI reads your tool's name, description and schema, and nothing else. A few habits make a big difference:

- **Say what it's for, in one or two sentences.** Mention limits and units: "Levels run from 1 to 20."
- **Use a precise schema.** `required`, `enum`, `minimum` and `maximum` all help, and the relay rejects arguments that don't match before your code runs.
- **Return something useful.** The new state, an id, or a short confirmation. Keep results small: anything over about 90,000 characters is refused.
- **Throw on failure, with a message the AI can act on.** `throw new Error("no character called Ayla")` reaches it as an error result, and it can retry.
- **Mark what's risky.** `annotations: { destructiveHint: true }` tells the AI a tool can't be taken back, and `readOnlyHint: true` that it only reads. AI apps and their users' settings use these to decide when to ask before a call. Tabwire itself shows no prompts.

## `new Tabwire(options)`

| Option | Default | |
| --- | --- | --- |
| `app` | required | Your app's id: lowercase letters, digits and dashes. It becomes the connector address `/s/<app>/mcp`, so keep it stable. |
| `title` | `document.title` | The name the AI uses for your app, as in "Recipe Box isn't open". |
| `relay` | `"user"` | `"user"` asks the user for their relay address in the connect dialog. Pass an address to fix it, for example `"http://localhost:8787"` in development. |
| `debug` | `false` | Logs connection events and every call, with arguments and results, to the console. |
| `strings` | English | Replaces any text in the dialog. See [Translating](#translating). |
| `storage` | `localStorage` | Where the relay address and this browser's token are kept. |
| `autoConnect` | `true` | Connect on page load when this browser is already connected. |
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

**What `execute` can return**

| You return | The AI gets |
| --- | --- |
| a string | that text |
| an object or array | the JSON as text, and an object also as `structuredContent` |
| nothing | "Done." |
| a full MCP `CallToolResult` | that result, unchanged |
| a thrown error | an error result: "The app reported an error: …" |

`tabwire.callTool(name, args)` runs a tool directly, without the relay. It's handy in your own tests.

## Before each AI call

`beforeAgentCall` runs before every call from an AI, ahead of the tool. Use it to show that an AI is working, close an open editor, or ask the user. Throw to refuse the call: the tool doesn't run, and the AI gets your message, so say why and what would help.

```ts
const tabwire = new Tabwire({
  app: "recipes",
  beforeAgentCall: ({ tool, client, readOnly }) => {
    showBadge(`${client.name} is working…`);
    if (!readOnly && editorIsOpen()) {
      throw new Error("The user is editing a recipe. Ask them to close the editor, then try again.");
    }
  },
});
```

`readOnly` is true only for tools marked `annotations: { readOnlyHint: true }`; treat anything else as a change. Time spent here counts against the call's timeout (20 s by default), so if you ask the user, raise the tool's `timeoutMs`.

## Connection state

```ts
tabwire.subscribe(({ status }) => {
  button.textContent = status === "connected" ? "AI connected" : status === "in-use-elsewhere" ? "AI in another tab" : "Connect AI";
});
```

| `status` | Meaning |
| --- | --- |
| `needs-relay` | No relay address yet |
| `needs-enrollment` | This browser isn't connected to the relay yet |
| `enrolling` | The passphrase window is open |
| `connecting` | Connecting, or reconnecting after the network dropped |
| `connected` | Ready. `connector` holds the MCP address to add to an AI app. |
| `unreachable` | The relay isn't answering. Retrying. |
| `in-use-elsewhere` | Another tab or browser has this app's connection. The dialog offers **Use here**. |
| `relay-outdated` | The relay is older than this library needs. The dialog shows the update command. |

`openConnectDialog()` opens the dialog. Call it straight from a click handler: the passphrase window is a popup, and browsers only allow popups that start from a tap or click.

`destroy()` disconnects and removes everything the instance added to the page. Call it if you create a `Tabwire` somewhere that can go away, like a component.

## Several tabs

An app's connection belongs to one tab at a time, and AI calls go only there, so the user always knows which tab the AI is working in. A tab opened later doesn't take it: its status is `in-use-elsewhere`, and the dialog's **Use here** button moves the connection with `takeOver()`. The tab that loses it stays disconnected until someone moves it back, so tabs never fight over it.

If you'd rather the connection follow the user, call `tabwire.takeOver()` yourself, for example when the tab gains focus or an edit starts. Reconnects after a reload or a network drop keep the connection in the same tab without asking.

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

## Translating

Every piece of UI text lives in one table. Override any of it:

```ts
new Tabwire({
  app: "codex-magica",
  strings: { dialogTitle: "MI csatlakoztatása", enrollButton: "Böngésző csatlakoztatása" },
});
```

The keys and English defaults are in [`src/strings.ts`](src/strings.ts).

## Content Security Policy

If your app sets `connect-src`, allow the relay. Personal relays run on `workers.dev`:

```
connect-src 'self' https://*.workers.dev wss://*.workers.dev;
```

In development, add `http://localhost:8787 ws://localhost:8787`.

## Phones and tablets

iOS and iPadOS pause a tab soon after it leaves the screen. The library reconnects the moment the page is shown again, and the relay waits up to 90 seconds for it, so the usual flow is: ask your AI, switch to your app, and the call lands. The AI is asked to remind the user once per conversation.
