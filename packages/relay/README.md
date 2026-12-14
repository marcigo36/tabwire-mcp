# Tabwire relay

The Cloudflare Worker between AI agents and your app tabs. You don't install this package: [`tabwire-relay`](../cli) bundles it and deploys it for you.

## What's inside

- **`AppHub`**, a Durable Object per app. It holds the WebSockets of the app's open tabs, forwards each call to the one tab that holds the app's connection, and caches the app's tool list for when every tab is closed.
- **`Owner`**, a single Durable Object that checks the owner passphrase, or a code from `npx tabwire-relay code` (its hash in KV, for 15 minutes), locks both after repeated wrong tries, and keeps the replay records for client assertions, so they cost no KV writes.
- **MCP**, served with the official TypeScript SDK at `/s/<app>/mcp`, one connector per app.
- **OAuth**, from `@cloudflare/workers-oauth-provider`, with one authorization server per app at `/s/<app>`. The sign-in page asks for the owner passphrase.
- **KV**, for OAuth grants and tokens. AI apps identify themselves with a client metadata document, which isn't stored.

| Path | |
| --- | --- |
| `GET /v1/info` | Version check for the page library (CORS open) |
| `GET /v1/page?app=<app>` | The tab's WebSocket |
| `GET /enroll?app=<app>` | The passphrase window that connects a browser (it takes a code too) |
| `/s/<app>/mcp` | The app's MCP endpoint |
| `/s/<app>/authorize`, `/s/<app>/oauth/token` | The app's OAuth endpoints. AI apps identify themselves with a client metadata document; there's no client registration. |
| `/.well-known/…` | OAuth discovery for each app |

## Settings

| | |
| --- | --- |
| `OWNER_PASSPHRASE` | Secret. The one key to the relay. Every browser connection and AI sign-in is bound to it. |
| `TAB_WAIT_SECONDS` | How long a call waits for the app's tab. Default 90, at most 240. Set it as a secret (`npx wrangler secret put TAB_WAIT_SECONDS --name tabwire-relay`): a plain variable is removed by the next `npx tabwire-relay deploy`. |
| `ALLOWED_REDIRECT_URIS` | Extra sign-in addresses, comma-separated, for MCP clients the relay doesn't know (see [`src/redirects.ts`](src/redirects.ts)). Set it as a secret, so deploys keep it: `npx wrangler secret put ALLOWED_REDIRECT_URIS --name tabwire-relay`. |

## Running from source

```sh
cp .dev.vars.example .dev.vars   # OWNER_PASSPHRASE for local runs
npm run dev                      # http://localhost:8787, with live reload
```

The tests in `test/` run this Worker under a real `wrangler dev` and drive it with the official MCP client.
