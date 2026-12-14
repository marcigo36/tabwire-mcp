<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/icon-dark.svg">
  <img src="docs/assets/icon-light.svg" alt="The Tabwire mark: a browser tab with two plug slots" width="96">
</picture>

# Tabwire

**Let any AI agent use your web app.**<br>
Add a few lines, and your app's open tab becomes an MCP server your users' AI can call.

Claude · ChatGPT · VS Code · Claude Code · Codex

[Website](https://marcigo36.github.io/tabwire-mcp/) · [Add it to your app](#add-it-to-your-app) · [What your users do](#what-your-users-do) · [How it works](#how-it-works) · [Security](#security)

[![CI](https://github.com/marcigo36/tabwire-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/marcigo36/tabwire-mcp/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-1A1A1A?logo=modelcontextprotocol&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflareworkers&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-6E7781)](LICENSE)

</div>

- **Your code does the work.** No scraping, no clicking through the page. You write the tools, and they run in your app, with your validation and your save path.
- **Any agent, any device.** Your app becomes a standard MCP server with standard OAuth sign-in. Your users add it once to the AI app they use, and it works wherever that AI app runs, phones included.
- **Nothing to host.** Each user runs a small relay on their own free Cloudflare account, set up with one command. You run no server, there's no Tabwire service, and the relay stores none of your app's data.

## Add it to your app

```sh
npm install @tabwire/page
```

```ts
import { Tabwire } from "@tabwire/page";

const tabwire = new Tabwire({ app: "recipe-box", title: "Recipe Box" });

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

That's the whole integration. Your users press **Connect** once, and their AI can call `add_recipe` from then on. The library has no dependencies and includes React hooks. The [`@tabwire/page` guide](packages/page) covers the rest.

**Already have an MCP server?** Expose it as is: `exposeMcpServer(tabwire, server)` from `@tabwire/page/mcp` serves a server written with the official SDK, with its tools, resources and prompts.

## What your users do

Your users set Tabwire up once, with the **[setup guide](https://marcigo36.github.io/tabwire-mcp/setup)**:

1. **Deploy a relay** on their free Cloudflare account, with `npx tabwire-relay deploy`.
2. **Connect your app.** They press your Connect button, paste their relay address and type their passphrase.
3. **Add it to their AI.** Your app then shows its MCP address, which they add to Claude, ChatGPT or another AI app.

The connect dialog links users without a relay to the guide, so you don't need setup docs of your own. Link to it from your help pages too, or point the dialog at your own page with the `setupGuide` option.

<table>
<tr>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/connect-dialog-dark.webp">
  <img src="docs/assets/connect-dialog-light.webp" alt="The connect dialog in an app, showing Connected and the MCP address to add to an AI app, with a Copy button">
</picture>

**In your app.** The built-in connect dialog links the browser to their relay, then hands them the address to add to their AI app. It follows your page's light or dark mode, and takes your accent colour and font.
</td>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/consent-dark.webp">
  <img src="docs/assets/consent-light.webp" alt="The relay's sign-in page: Allow Claude to use tabwire-demo?, with the client's name, a warning, a passphrase field and Allow and Deny buttons">
</picture>

**On their relay.** When they add the app to an AI app, their relay asks for their passphrase and shows exactly who gets access.
</td>
</tr>
</table>

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
  <img src="docs/assets/how-it-works-light.svg" alt="The user's AI app talks MCP to their relay on Cloudflare, which forwards each tool call over a WebSocket to your app's open browser tab." width="100%">
</picture>

1. Your app's tab connects to the user's relay and tells it which tools it has.
2. The user's AI app connects to the relay as an MCP server. Each app has its own address on it, such as `https://tabwire-relay.you.workers.dev/s/recipe-box/mcp`.
3. When the AI calls a tool, the relay forwards the call to the tab, the tab runs your `execute`, and the result goes back. If your app is open in several tabs, one of them has the connection, and **Use here** in another tab moves it.
4. While the tab is closed, the AI still sees your tools. A call waits up to 90 seconds for the tab to come back, then tells the AI to ask the user to open your app.

**On phones and tablets** a browser pauses a tab soon after it leaves the screen. The page reconnects the moment it's shown again, so in practice the user asks their AI, switches to your app, and the call lands. The AI is asked to remind them once per conversation. On a computer, background tabs keep working.

## Works with

An AI app can sign in to a relay if it identifies itself with a [client metadata document](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration), the way MCP now recommends. The relay has no client registration, so strangers can't fill its storage, and it sends sign-ins only to the clients it knows and to programs on the user's own computer.

| AI app | Works | Tried |
| --- | --- | --- |
| Claude: web, desktop, iPhone, iPad, Android | Yes | Yes, on the web and iPad |
| Claude Code | Should | Not yet: the relay accepts its client metadata document |
| ChatGPT | Should | Not yet: the relay accepts its client metadata document |
| Codex | Should, with a deployed relay | Not yet: the relay accepts its client metadata document |
| VS Code 1.106 and later | Should | Not yet: the relay accepts its client metadata document |
| Cursor | Not until it supports client metadata documents | |
| Gemini CLI, Mistral Le Chat | No: they only use client registration | |
| Anything else | If it supports client metadata documents, and signs in through a program on the user's computer or an address the relay owner [allows](packages/relay#settings) | |

## Develop locally

Run a relay on your own computer, with no Cloudflare account:

```sh
npx tabwire-relay dev
```

It prints its address (`http://localhost:8787`) and a passphrase. Point your app at it, and turn on logging:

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

Run `/mcp` in Claude Code to sign in, and ask it to use your app. Hosted AI apps like Claude and ChatGPT can't reach your computer, and Codex signs in only to a deployed relay, so to try those, deploy a relay of your own as in the [setup guide](https://marcigo36.github.io/tabwire-mcp/setup).

## Security

- **One key per user.** A relay's owner passphrase is the only key to it, needed to connect a browser and to sign an AI app in. An owner who lost it gets a 15-minute code from the CLI, which needs their Cloudflare login. Ten wrong tries within 15 minutes lock both for a while, and changing the passphrase signs everyone out at once.
- **Bound to your site.** A browser's connection is tied to your app's origin, which the browser itself reports. A copied token is useless on another site.
- **Known clients only.** A sign-in can only go to the AI apps [above](#works-with), to programs on the user's computer, or to addresses the relay owner adds. A stranger's look-alike client gets nothing, even if the user types their passphrase.
- **Checked arguments.** The relay checks every call's arguments against your tool's schema before your code sees them.
- **Approvals.** The user's AI app decides which tools run freely and which ask first. Mark risky tools with `annotations: { destructiveHint: true }`. Your app hears of every call first, through `beforeAgentCall`, and can refuse it.
- **Hard to exhaust.** Signing in stores nothing until the passphrase is typed, so a stranger can't use up a free plan's storage and break sign-ins.
- **Nothing stored.** Tool arguments and results pass through memory only. The relay stores the tool list, hashed tokens and the sign-in records it needs, and nothing else.

## Packages

| Package | What it's for |
| --- | --- |
| [`@tabwire/page`](packages/page) | For your app: registers tools, connects to the relay, shows the connect dialog. |
| [`tabwire-relay`](packages/cli) | For your users: deploys and updates their relay. For you: runs one locally. |
| [`packages/relay`](packages/relay) | The relay itself, a Cloudflare Worker. It ships inside `tabwire-relay`. |
| [`examples/demo`](examples/demo) | A small party-sheet app, used for testing and as a working example. |

## What's next

- **Hosted relays.** An app could run one relay for all of its users, so they skip the setup entirely. They'd connect through their account in your app, and confirm their AI app with a short code your app shows. It's designed, not built: if you'd like it for your app, [open an issue](https://github.com/marcigo36/tabwire-mcp/issues).
- **One relay address for every app.** Today users paste their relay address into each app once. A shared picker would remember it.
- **Your app inside the chat**, as an interactive view through MCP Apps.

## Working on Tabwire

Requires Node.js 22.12 or newer.

```sh
git clone https://github.com/marcigo36/tabwire-mcp.git
cd tabwire-mcp
npm install
npm run build
```

| Command | What it does |
| --- | --- |
| `npm test` | Unit and integration tests, with the relay under a real `wrangler dev` |
| `npm run test:e2e` | The demo in real Chrome and WebKit, connected through the dialog and driven by an MCP client |
| `npm run typecheck` | Type check every package |
| `npm run build` | The page library, and the CLI with the relay bundled in |
| `npm run dev:relay` | The relay from source on `http://localhost:8787`, with live reload (first `cp packages/relay/.dev.vars.example packages/relay/.dev.vars`) |
| `npm run dev:demo` | The demo app on `http://localhost:5173` |

The design, the decisions behind it and the open questions are in [docs/spec.md](docs/spec.md). The [website](https://marcigo36.github.io/tabwire-mcp/) and its setup guide are in `docs` too, and GitHub Pages publishes them from `master`.

## License

[MIT](LICENSE). Built with the help of Claude Code; commits made together with it are marked as co-authored.

<div align="center">
<br>
<sub>Made by <a href="https://github.com/marcigo36">Márton Dániel</a>.</sub>
</div>
