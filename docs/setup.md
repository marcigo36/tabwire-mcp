<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/icon-dark.svg">
  <img src="assets/icon-light.svg" alt="The Tabwire mark: a browser tab with two plug slots" width="72">
</picture>

# Connect your AI to a web app

</div>

Connect <span class="app-name">a web app you use</span> to Claude, ChatGPT or another AI app, and your AI can read and change things in it for you, with the tools the app offers: "add this recipe", "level my character up".

It works through a **relay**, a small server of your own on a free Cloudflare account. You set it up once, on a computer. After that, one relay serves every app that supports Tabwire, on every device, phones included. There's no Tabwire company in between, and nobody else can use your relay.

[What you need](#what-you-need) · [1. Deploy your relay](#1-deploy-your-relay) · [2. Connect the app](#2-connect-the-app) · [3. Add it to your AI](#3-add-it-to-your-ai) · [Using it](#using-it) · [Looking after your relay](#looking-after-your-relay) · [If something goes wrong](#if-something-goes-wrong)

## What you need

- **A computer, once.** A Mac, Windows or Linux computer for the setup. Everything after that also works from a phone or tablet.
- **Node.js 22.12 or newer.** Get the LTS version from [nodejs.org](https://nodejs.org). To check what you have, run `node --version` in a terminal.
- **A Cloudflare account.** The free plan is enough, and going over a free limit makes calls fail rather than cost money. If you don't have an account, you can create one during the setup.
- **An AI app that takes remote MCP servers**, sometimes called connectors. Claude does, on the web, the desktop and its phone apps. [Which others work](https://marcigo36.github.io/tabwire-mcp/#works-with).

## 1. Deploy your relay

Open a terminal: **Terminal** on a Mac, **Terminal** or **PowerShell** on Windows. Then run:

```sh
npx tabwire-relay deploy
```

1. npm asks to install `tabwire-relay`. Answer `y`.
2. Your browser opens to log in to Cloudflare. Allow the access it asks for, then go back to the terminal.
3. It asks for an **owner passphrase**. Press Enter, and it makes up a strong one that's easy to type on a phone. **Save it in your password manager.** It's the only key to your relay, and it's shown once.
4. It prints your **relay address**, such as `https://tabwire-relay.you.workers.dev`. Keep it too: you paste it into each app.

A brand-new Cloudflare account first needs a workers.dev subdomain, picked once. If yours has none, the setup says so and links to the page where you choose it. To see every command, run `npx tabwire-relay --help`.

## 2. Connect the app

<span class="app-back">Go back to the app, and open its window for connecting your AI: if an app sent you here, it's the window you came from.</span>

1. Paste your relay address, and press **Continue**.
2. Press **Connect this browser**. A window from your relay opens: type your passphrase there.
3. The app shows **Connected**, and an MCP address that ends in `/mcp`. Copy it.

You do this once for each app, in each browser you use it in. If you use the app on your computer and your iPad, connect it in both.

## 3. Add it to your AI

Add the MCP address to your AI app, once for each app. Your relay's sign-in page then opens. Check that it names the AI app you're adding it to, type your passphrase, and press **Allow**.

- **Claude:** **Settings › Connectors › Add custom connector**. Name it after the app, paste the address, and press **Connect**. The connector then also works in Claude's iPhone, iPad and Android apps.
- **Claude Code:** `claude mcp add --transport http <app name> <the address>`, then run `/mcp` to sign in.
- **ChatGPT, VS Code, Codex and others:** add the address where the app takes a remote MCP server. These should work, but haven't all been tried yet.

Only type your passphrase on your relay's own pages, whose address starts with your relay address. The sign-in page shows which AI app is asking. If you didn't just add the app yourself, press **Deny**: a link from someone else could connect their account to your app.

## Using it

**Keep the app open.** The AI's calls go to the app's open tab. If it's closed, the AI waits up to 90 seconds for it, then asks you to open it. The AI still sees the app's tools while it's closed.

**Ask in your own words**, like "add a pancake recipe to Recipe Box". If the AI doesn't seem to know the app, check that its connector is turned on for the chat.

**Several tabs.** One tab has the connection, and the AI works only there. To move it, press **Use here** in the other tab's connect window.

**On a phone or tablet**, the browser pauses a tab soon after you leave it. Ask your AI, then switch to the app: it reconnects at once and the call goes through. On a computer, background tabs keep working.

**You decide what runs freely.** Most AI apps let you choose, for each tool, whether it runs on its own or asks you first.

**Another app?** Do steps 2 and 3 for it. Your relay is the same.

## Looking after your relay

| To | Do this |
| --- | --- |
| Update the relay | `npx tabwire-relay@latest deploy`. An app that needs a newer relay tells you so, and shows the command. |
| Connect without your passphrase, if you've lost it | `npx tabwire-relay code`. It prints a code that works instead of the passphrase for 15 minutes, and signs nobody out. On your relay's page, tick **I lost my passphrase** and enter it. |
| Change the passphrase | `npx tabwire-relay passphrase`. It needs only your Cloudflare login, not the old passphrase. It signs out every browser and AI app, which then connect again with the new one, and ends any codes. |
| Disconnect one browser | The app's connect window › **Forget this browser** |
| Disconnect one AI app | Remove the connector in the AI app |
| Delete the relay | `npx tabwire-relay remove`. Your apps and their data aren't touched. |

**What your relay keeps.** Each app's list of tools, and the sign-ins it has given out, as hashes. What the AI sends to an app and what the app answers only pass through it. It runs on your own Cloudflare account, and only you have its passphrase.

## If something goes wrong

| You see | What to do |
| --- | --- |
| "Couldn't reach a relay at that address" | Check that you pasted the whole address, starting with `https://`. A brand-new relay can take a minute to start answering. |
| "Your browser blocked the window" | Allow pop-ups for the app's site, then press **Connect this browser** again. |
| "Too many wrong tries" | After ten wrong passphrases or codes in 15 minutes, the relay waits a while. Try again after the time it shows. |
| "That code isn't right" | Codes last 15 minutes, and end early when the passphrase changes or the relay is updated. Run `npx tabwire-relay code` again for a new one. |
| "Your relay no longer knows this browser" | The passphrase was changed, or the browser forgotten. Connect it again with the current passphrase. |
| "This app needs a newer relay" | Run the command the app shows, on your computer. |
| "Can't reach your relay right now" | Check your internet connection, then press **Try again**. |
| "Your AI is using this app in another tab or browser" | Press **Use here** to move the connection to this tab. |
| "Client not allowed" on the sign-in page | Your relay signs in only the AI apps it knows, and programs on your computer. [Which ones](https://marcigo36.github.io/tabwire-mcp/#works-with). To allow another, find its sign-in (redirect) address in its docs and run `npx wrangler secret put ALLOWED_REDIRECT_URIS --name tabwire-relay`, then paste the address. Several go in one line, separated by commas. |
| The AI says the app isn't open | Open the app, and check that its connect window says **Connected**. |

Still stuck? [Open an issue](https://github.com/marcigo36/tabwire-mcp/issues).
