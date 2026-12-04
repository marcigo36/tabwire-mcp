# @tabwire/collections

Give AI agents your app's data in one call. From the functions your app already has, it generates list, get, create, update and delete tools, plus one `undo_last_change` for all of them. Any storage works: localStorage, IndexedDB, your API, a state store.

```sh
npm install @tabwire/page @tabwire/collections
```

```ts
import { Tabwire } from "@tabwire/page";
import { exposeCollection } from "@tabwire/collections";

const tabwire = new Tabwire({ app: "codex-magica" });

exposeCollection(tabwire, {
  name: "character",
  description: "Characters in the user's party. Levels run from 1 to 20.",
  schema: characterSchema,
  list: () => characters.map(({ id, name, level }) => ({ id, name, level })),
  get: (id) => characters.find((c) => c.id === id),
  apply: (id, next) => {
    const errors = checkRules(next); // your rules, beyond the schema
    if (errors.length) return { ok: false, errors };
    save(next);
    return { ok: true };
  },
  create: (item) => ({ ok: true, id: save(item).id }),
  remove: (id) => deleteCharacter(id),
});
```

## The tools the AI gets

| Tool | What it does |
| --- | --- |
| `list_characters` | Short summaries with ids, from your `list`. A long list comes in parts; `offset` continues it. |
| `get_character` | One item and its version. `fields` reads only part of a large item. |
| `update_character` | Applies a JSON Patch to one item, if its version still matches |
| `create_character` | Adds an item. Only if you pass `create`. |
| `delete_character` | Deletes an item. Only if you pass `remove`. Marked destructive. |
| `undo_last_change` | Reverts the last create or update in any collection. Shared by every collection on the page. |

## How updates stay safe

- **Small patches.** The AI sends JSON Patch operations, such as `{ "op": "replace", "path": "/level", "value": 5 }`, instead of rewriting the whole item.
- **Version checks.** Every update names the version the AI read. If the user changed the item since, the update is refused and the AI reads it again.
- **Your validation.** The patched item is checked against `schema`, and then your `apply` decides. Errors go back to the AI per field, so it can fix the patch and retry.
- **Undo.** The last 50 changes can be undone. Undo refuses if the item changed elsewhere in the meantime.
- **Large strings stay out.** Strings over 32 KB, like embedded images, come back as `{"$omitted": "…"}` and can't be patched, so they never fill the AI's context or get mangled.

## Options

| Option | | |
| --- | --- | --- |
| `name` | required | Singular, snake_case: `"character"` gives `list_characters`, `get_character` and so on. |
| `plural` | `name + "s"` | For the list tool, when English needs help: `"party_member"` → `"party_members"`. |
| `description` | | Guidance for the AI, added to every tool's description. |
| `schema` | required | JSON Schema (2020-12) of one item. |
| `list()` | required | Short summaries, for example `{ id, name }`. Keep them small. |
| `get(id)` | required | The full item, or `undefined`. |
| `apply(id, next)` | required | Saves the patched item. Returns `{ ok: true }` or `{ ok: false, errors }`. |
| `create(item)` | | Saves a new item. Returns `{ ok: true, id }` or `{ ok: false, errors }`. |
| `remove(id)` | | Deletes an item. |
| `version(id)` | hash of the item | Any string that changes whenever the item does, such as an `updatedAt` timestamp. Cheaper than hashing large items. |

Errors are strings, or `{ path, message }` with a JSON Pointer to the field.

`exposeCollection` returns a function that removes the tools again.
