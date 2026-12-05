# Tabwire demo

A small party-sheet app: characters in `localStorage`, exposed to AI agents through four tools the app writes itself: `list_characters`, `get_character`, `update_character` and `level_up`. Read [`src/main.ts`](src/main.ts) for a complete integration.

```sh
# from the repository root
npm install && npm run build
npx tabwire-relay dev        # or: npm run dev:relay
npm run dev:demo             # http://localhost:5173
```

1. Open http://localhost:5173, press **Connect AI**, enter `localhost:8787`, then **Connect this browser** and type the passphrase the relay printed.
2. Add it to a local agent, for example Claude Code: `claude mcp add --transport http tabwire-demo http://localhost:8787/s/tabwire-demo/mcp`, then run `/mcp` to sign in.
3. Ask your AI to level up Ayla, or to write a backstory into Bren's notes. The card flashes when a change lands.

In development the page logs every call to the console (`debug: import.meta.env.DEV`).
