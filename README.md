# Tabwire MCP

Let Claude see and edit any web app: an open browser tab exposes its tools to Claude through the user's own relay on their own Cloudflare account. The design is in [docs/spec.md](docs/spec.md).

| Package | What it is |
| --- | --- |
| [`@tabwire/page`](packages/page) | Registers tools, finds the relay, shows the connect dialog, asks before risky calls. No runtime dependencies. |
| [`@tabwire/collections`](packages/collections) | Generates list/get/create/update/delete tools and a shared `undo_last_change` from an app's own data functions. |
| [`@tabwire/relay`](packages/relay) | The Cloudflare Worker: MCP server (SDK v2), OAuth (workers-oauth-provider), one Durable Object per app. |
| [`examples/demo`](examples/demo) | A plain page with one collection, used for manual testing and the tutorial. |

## Run it locally

```sh
npm install
cp packages/relay/.dev.vars.example packages/relay/.dev.vars   # owner passphrase for wrangler dev
npm run dev:relay    # relay on http://localhost:8787
npm run dev:demo     # demo on http://localhost:5173
```

1. Open http://localhost:5173, press **Connect Claude**, enter `localhost:8787`, then **Connect this browser** and type the passphrase from `.dev.vars` in the window that opens.
2. Add the connector to Claude Code:
   ```sh
   claude mcp add --transport http tabwire-demo http://localhost:8787/s/tabwire-demo/mcp
   ```
3. In Claude Code, run `/mcp` to sign in (the relay asks for the passphrase again), then ask Claude to level up Ayla or rename Bren. The card flashes when a change lands.

## Tests

```sh
npm test            # everything
npm run test:relay  # relay integration tests under a real `wrangler dev`
```

The relay tests start their own `wrangler dev` on port 8799 and drive it with the official MCP SDK client, a simulated page, and the real `@tabwire/page` running in Node.
