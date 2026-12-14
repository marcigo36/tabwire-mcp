# tabwire-relay

**Your own [Tabwire](https://github.com/marcigo36/tabwire-mcp) relay, on your own Cloudflare account.** It lets AI agents use the web apps you connect to it. One command sets it up, and the relay itself is bundled in this package.

```sh
npx tabwire-relay deploy
```

You need Node.js 22.12 or newer (Wrangler needs it) and a Cloudflare account. The free plan is enough, and going over a free limit makes calls fail rather than cost money.

New to Tabwire? The [setup guide](https://marcigo36.github.io/tabwire-mcp/setup) takes you from here to your AI using an app, step by step. This page is the command reference.

## Commands

| Command | |
| --- | --- |
| `npx tabwire-relay deploy` | Deploys your relay, or updates it to this version |
| `npx tabwire-relay dev` | Runs a relay on this computer, for local agents and app development |
| `npx tabwire-relay code` | Prints a code that works instead of your passphrase for 15 minutes |
| `npx tabwire-relay passphrase` | Changes the owner passphrase and signs out everyone, ending any codes |
| `npx tabwire-relay remove` | Deletes the relay and everything it stores |

| Option | |
| --- | --- |
| `--name <name>` | The Worker's name. Default `tabwire-relay`. Its address becomes `https://<name>.<your-subdomain>.workers.dev`. |
| `--account <id or name>` | Which Cloudflare account to use, if your login has several. Otherwise you're asked. |
| `--port <port>` | Port for `dev`. Default 8787. |

## deploy

```
  ◆ Tabwire relay · deploy tabwire-relay

  ✓ Cloudflare account Your Account
  ? Choose a passphrase (or press Enter to generate a strong one):
  ✓ Storage for AI sign-ins tabwire-relay-oauth
  ✓ Deploying relay version 2
  ✓ Relay is online

  Your relay address
  https://tabwire-relay.you.workers.dev
```

1. Logs in to Cloudflare through Wrangler if needed, in your browser.
2. On the first run, asks for an **owner passphrase** of at least 10 characters. Press Enter and it generates one, easy to type on a phone, and shows it once. Save it in your password manager. If you lose it, `code` gets you in without it.
3. Finds or creates the storage for AI sign-ins.
4. Deploys the relay and waits until it answers.

Running it again is safe: it updates the relay and keeps your passphrase, connected browsers and AI sign-ins. To update to the newest relay, run `npx tabwire-relay@latest deploy`. An app tells you when it needs a newer relay.

## code

```
  ◆ Tabwire relay · code tabwire-relay

  ✓ Cloudflare account Your Account
  ✓ Code saved on your relay

  Code
  k7qd-m2xp
  Works instead of your passphrase for 15 minutes, as often as you need.
```

For when you've lost the passphrase. On your relay's page, tick **I lost my passphrase** under the passphrase field and enter the code. It works for connecting browsers and for signing in AI apps, as often as you need for 15 minutes, so one code covers setting up a new app. Your Cloudflare login is the proof that it's you, and nobody is signed out. Only a hash of the code goes to your relay's storage, which forgets it after 15 minutes. A new passphrase ends the code at once, and so does updating the relay. It needs a relay from version 2 on: if the relay's page has no **I lost my passphrase**, update it with `npx tabwire-relay@latest deploy`, then make a new code.

## passphrase

Changes the owner passphrase. This **signs out everyone**: every connected browser and every AI connection has to connect again with the new passphrase, and codes from `code` stop working. Use it whenever you think the passphrase got out.

## dev

```sh
npx tabwire-relay dev
```

Runs the same relay on `http://localhost:8787`, with its own passphrase. The passphrase is generated on the first run, kept in `~/.config/tabwire`, and printed at every start, and your connections survive restarts. Requests are logged as they come in.

Only clients on your computer can reach it, such as Claude Code or VS Code. Hosted AI apps like claude.ai and ChatGPT connect from their own servers, so they need a deployed relay. Codex can't sign in to it either: chatgpt.com answers 403 when a relay on your computer fetches Codex's client metadata document, while a deployed relay gets it (checked Dec 6, 2026).

## remove

Deletes the Worker and its storage, after you type its name to confirm. Your apps and their data aren't touched. To start over, run `deploy` again: the address stays the same.

## Without a terminal

For scripts and CI, set `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`, or pass `--account`) for Cloudflare, and `TABWIRE_PASSPHRASE` for the first deploy or a passphrase change. Without it, the first deploy generates and prints a passphrase; `passphrase` refuses, rather than sign everyone out with the new one only in a log. `remove` always asks in a terminal. In a terminal, `TABWIRE_PASSPHRASE` is ignored: you're asked, so a passphrase you're replacing can't come back from your environment. The CLI hides `CLOUDFLARE_ENV` and `WRANGLER_CI_OVERRIDE_NAME` from Wrangler, since either would make it deploy a Worker of another name. Extra words after the command are refused: use `--name` to pick the relay.

## Troubleshooting

- **"Your Cloudflare account has no workers.dev subdomain yet."** New accounts pick one once in the Cloudflare dashboard. The message links to the page.
- **The address doesn't load right after the first deploy.** New workers.dev addresses can take a minute to work everywhere.
- **Several Cloudflare accounts.** Pass `--account` with the account's id or name.
