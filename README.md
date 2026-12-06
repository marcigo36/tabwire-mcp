<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
    <img src="docs/assets/banner-light.svg" alt="tabwire: let any AI agent use your web app" width="100%">
  </picture>
</p>

<p align="center">
  <a href="#add-it-to-your-app">Add it to your app</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#set-up-in-three-steps">Set up</a> ·
  <a href="#works-with">Works with</a> ·
  <a href="#develop-locally">Develop locally</a> ·
  <a href="#security">Security</a>
</p>

Tabwire turns your web app's open tab into tools any AI agent can call: Claude, ChatGPT, VS Code, Claude Code, Codex, or another [MCP](https://modelcontextprotocol.io) client that signs in the way MCP now recommends (see [Works with](#works-with)). The agent works with your users' data through your app's own code, from a computer or a phone.

- **Your code does the work.** No scraping, no clicking through the page. You write the tools, and they run in your app with your validation and your save path.
- **Any agent, any device.** Each app becomes a standard MCP server with standard OAuth sign-in. Add it once to the AI app you use, and it works on every device that AI app runs on.
- **Nobody in the middle.** Each user runs a small relay on their own free Cloudflare account, set up with one command. There's no Tabwire server, and the relay stores none of your app's data.

> [!NOTE]
> **Pre-release.** The packages aren't on npm yet. Everything below works from this repository today.

## Add it to your app

```sh
npm install @tabwire/page
```

```ts
import { Tabwire } from "@tabwire/page";

const tabwire = new Tabwire({ app: "recipe-box" });

tabwire.registerTool({
  name: "add_recipe",
  description: "Add a recipe to the user's recipe box.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      ingredients: { type: "array", items: { type: "string" } },
    },
    required: ["title"],
  },
  execute: ({ title, ingredients = [] }) => {
    const recipe = recipes.add({ title, ingredients }); // your app's own code
    return { id: recipe.id, title: recipe.title };
  },
});

connectButton.onclick = () => tabwire.openConnectDialog();
```

That's the whole integration. Your users press **Connect** once, and their AI can call `add_recipe` from then on. The library has no runtime dependencies, and a React hook is included.

### Your tools, your code

Tabwire generates no tools. You decide what the AI can do, name each tool, describe its arguments with a JSON Schema, and run it through the same code your UI uses. The relay checks arguments against the schema before a call reaches your page. Your validation errors go back to the AI as messages it can act on, and AI changes land in your app's own undo history, if it has one.

### Already have an MCP server?

Expose it as is: `await exposeMcpServer(tabwire, server)` from `@tabwire/page/mcp` serves an MCP server written with the official SDK, with its tools, resources and prompts. The same server keeps working over stdio or HTTP.

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
    <img src="docs/assets/how-it-works-light.svg" alt="Your AI app talks MCP to your relay on Cloudflare, which forwards each tool call over a WebSocket to your app's open browser tab." width="100%">
  </picture>
</p>

1. Your app's tab connects to the user's relay and tells it which tools it has.
2. The AI app connects to the relay as an MCP server. Each app has its own address, such as `https://tabwire-relay.you.workers.dev/s/recipe-box/mcp`.
3. When the AI calls a tool, the relay forwards it to the tab, the tab runs your `execute`, and the result goes back. If the app is open in several tabs, one of them has the connection; **Use here** in another tab moves it.
4. While the tab is closed, the AI still sees the tool list. A call waits briefly for the tab to come back, then tells the AI to ask the user to open the app.

## Set up in three steps

This is what your users do, once. Put it in your docs.

**1. Deploy a relay.** On a computer with Node.js 22.12 or newer:

```sh
npx tabwire-relay deploy
```

It logs in to Cloudflare (a free account is enough), deploys the relay, and asks for an **owner passphrase**, or makes one up. Then it prints the relay's address.

**2. Connect the app.** In the app, press **Connect**, paste the relay address, and type the passphrase. The app then shows its MCP address.

**3. Add it to your AI.** Paste the MCP address where your AI app takes a remote MCP server, then sign in with the passphrase. In Claude, that's **Settings › Connectors › Add custom connector**, and it then works in Claude's mobile apps too. In ChatGPT, VS Code and others, it's their remote MCP server setting (see [Works with](#works-with)).

One relay serves every Tabwire app the user has. Updating it is `npx tabwire-relay@latest deploy`.

## Works with

Tabwire speaks plain MCP over HTTP, with OAuth sign-in. An AI app signs in if it identifies itself with a [client metadata document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) (CIMD), the way MCP now recommends; the relay has no client registration (DCR), so strangers can't fill its storage. For safety, the relay sends sign-ins only to the clients it knows and to programs on your own computer:

| Client | Works | Tried |
| --- | --- | --- |
| Claude: web, desktop, iPhone, iPad, Android | ✓ | ✓ on the web and iPad |
| Claude Code | Should | Not yet: the relay accepts its client metadata document |
| ChatGPT | Should | Not yet: the relay accepts its client metadata document |
| Codex | Should, with a deployed relay | Not yet: the relay accepts its client metadata document |
| VS Code 1.106 and later | Should | Not yet: the relay accepts its client metadata document |
| Cursor | Not until Cursor supports client metadata documents | — |
| Gemini CLI, Mistral Le Chat | No: they only register (DCR) | — |
| Anything else | If it supports client metadata documents, and its sign-in address is a program on your computer or one the relay owner allows (see the [relay settings](packages/relay#settings)) | — |

## Develop locally

Run a relay on your own machine, with no Cloudflare account:

```sh
npx tabwire-relay dev
```

It prints the address (`http://localhost:8787`) and a passphrase. Point your app at it, and turn on logging while you're at it:

```ts
const tabwire = new Tabwire({
  app: "recipe-box",
  relay: import.meta.env.DEV ? "http://localhost:8787" : "user",
  debug: import.meta.env.DEV, // logs connections and every call to the console
});
```

Then add the app to a local agent. For Claude Code:

```sh
claude mcp add --transport http recipe-box http://localhost:8787/s/recipe-box/mcp
```

Run `/mcp` in Claude Code to sign in, and ask it to use your app. Other local agents that support client metadata documents take the same address in their MCP settings, except Codex, which signs in only to a deployed relay. Hosted apps like claude.ai and ChatGPT can't reach your computer, so they need a deployed relay.

## Phones and tablets

iOS and iPadOS pause a browser tab soon after it leaves the screen, and no web API can keep it running. Tabwire handles this as well as it can:

- A call waits up to 90 seconds for the tab to come back, and the page reconnects the moment it's shown again.
- The first time the AI uses an app's tools in a conversation, it's asked to tell the user to keep the app open on screen until it reports back.
- If the tab doesn't come back in time, the AI is told the app isn't open, and asks the user to switch to it.
- An AI app that gives up on a call sooner shows its own timeout message instead. Claude allows 300 seconds; clients built on the MCP SDK's defaults allow 60.

In practice: ask your AI, switch to the app, and the call lands. On a computer, background tabs keep working.

## Security

- **One key.** The owner passphrase is the only key to a relay. It's needed to connect a browser and to sign an AI app in. Ten wrong tries within 15 minutes lock it for a while.
- **One lock.** `npx tabwire-relay passphrase` changes it and signs out every browser and every AI connection at once.
- **Bound to your site.** A browser's connection is tied to the app's origin, which the browser itself reports. A copied token is useless on another site.
- **Known clients only.** Sign-in uses OAuth, and a token can only go to the clients [above](#works-with) that can sign in, to programs on your own computer, or to addresses the relay owner adds. A stranger's look-alike client can't receive one, even if you type your passphrase.
- **Checked arguments.** The relay checks every call's arguments against the tool's schema before your code sees them.
- **Your approvals.** Your AI app's own settings decide which tools run freely and which ask first. Mark risky tools with `annotations: { destructiveHint: true }`. Your app hears of every call first through `beforeAgentCall`, and can refuse it.
- **Hard to exhaust.** AI apps identify themselves with a document they host, so signing in stores nothing until you type your passphrase. A stranger can't use up a free Cloudflare plan's storage writes and break sign-ins.
- **Nothing stored.** Tool arguments and results pass through memory only. The relay stores the tool list, hashed tokens and the sign-in records it needs, and nothing else.

## Packages

| Package | What it's for |
| --- | --- |
| [`@tabwire/page`](packages/page) | For your app: registers tools, connects to the relay, shows the connect dialog. No dependencies. |
| [`tabwire-relay`](packages/cli) | For your users: deploys and manages their relay. Also runs one locally. |
| [`packages/relay`](packages/relay) | The relay itself, a Cloudflare Worker. It ships inside `tabwire-relay`. |
| [`examples/demo`](examples/demo) | A small party-sheet app, used for testing and as a working example. |

## Working on Tabwire

```sh
npm install
cp packages/relay/.dev.vars.example packages/relay/.dev.vars   # local passphrase for dev:relay
npm run build        # the page library, and the CLI with the relay bundled in
npm test             # unit and integration tests, including the relay under a real wrangler dev
npm run test:e2e     # the demo in real Chrome and WebKit, connected through the dialog, driven by an MCP client
npm run dev:relay    # the relay from source on http://localhost:8787, with live reload
npm run dev:demo     # the demo app on http://localhost:5173
```

The design, the decisions behind it and the open questions are in [docs/spec.md](docs/spec.md).

## License

[MIT](LICENSE)
