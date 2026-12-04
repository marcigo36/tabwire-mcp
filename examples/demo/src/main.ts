import { exposeCollection } from "@tabwire/collections";
import { Tabwire } from "@tabwire/page";

interface Character {
  id: string;
  name: string;
  class: "fighter" | "wizard" | "rogue" | "cleric";
  level: number;
  stats: { strength: number; dexterity: number; intelligence: number };
  notes: string;
  updatedAt: string;
}

const characterSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string", minLength: 1, maxLength: 60 },
    class: { enum: ["fighter", "wizard", "rogue", "cleric"] },
    level: { type: "integer", minimum: 1, maximum: 20 },
    stats: {
      type: "object",
      properties: {
        strength: { type: "integer", minimum: 3, maximum: 18 },
        dexterity: { type: "integer", minimum: 3, maximum: 18 },
        intelligence: { type: "integer", minimum: 3, maximum: 18 },
      },
      required: ["strength", "dexterity", "intelligence"],
      additionalProperties: false,
    },
    notes: { type: "string" },
    updatedAt: { type: "string" },
  },
  required: ["id", "name", "class", "level", "stats", "notes"],
  additionalProperties: false,
};

// ── The app's own storage: localStorage ─────────────────────────────────────

const KEY = "demo:characters";
const seed: Character[] = [
  { id: "ayla", name: "Ayla", class: "fighter", level: 3, stats: { strength: 16, dexterity: 12, intelligence: 9 }, notes: "Carries her father's sword.", updatedAt: new Date(0).toISOString() },
  { id: "bren", name: "Bren", class: "wizard", level: 2, stats: { strength: 8, dexterity: 11, intelligence: 17 }, notes: "", updatedAt: new Date(0).toISOString() },
];

function load(): Character[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "") as Character[];
  } catch {
    return seed;
  }
}

let characters = load();

function save(character: Character): Character {
  const saved = { ...character, updatedAt: new Date().toISOString() };
  const i = characters.findIndex((c) => c.id === saved.id);
  characters = i >= 0 ? characters.with(i, saved) : [...characters, saved];
  localStorage.setItem(KEY, JSON.stringify(characters));
  render(saved.id);
  return saved;
}

function removeCharacter(id: string) {
  characters = characters.filter((c) => c.id !== id);
  localStorage.setItem(KEY, JSON.stringify(characters));
  render();
}

/** The app's own rule, beyond the schema: names are unique. */
function validate(c: Character): { path: string; message: string }[] {
  return characters.some((o) => o.id !== c.id && o.name.toLowerCase() === c.name.toLowerCase())
    ? [{ path: "/name", message: `another character is already called ${c.name}` }]
    : [];
}

// ── Tabwire ─────────────────────────────────────────────────────────────────

const allowWrites = document.querySelector<HTMLInputElement>("#allow-writes")!;
const agentBadge = document.querySelector<HTMLElement>("#agent")!;
let badgeTimer: ReturnType<typeof setTimeout> | undefined;

const tw = new Tabwire({
  app: "tabwire-demo",
  title: "Tabwire Demo",
  // Characters live in localStorage, so a reload loses nothing.
  reloadWhenStuck: true,
  debug: import.meta.env.DEV,
  // Runs before every AI call: show who is working, and refuse changes while the user has paused them.
  beforeAgentCall: ({ client, readOnly }) => {
    agentBadge.textContent = `${client.name} is ${readOnly ? "reading" : "making changes"}…`;
    agentBadge.hidden = false;
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => (agentBadge.hidden = true), 4_000);
    if (!readOnly && !allowWrites.checked) {
      throw new Error("The user has paused AI changes in this app. Ask them to tick “Let the AI make changes”, then try again.");
    }
  },
});

exposeCollection<Character, { id: string; name: string; class: string; level: number }>(tw, {
  name: "character",
  description: "Characters in a tabletop party. Stats run from 3 to 18; levels from 1 to 20.",
  schema: characterSchema,
  list: () => characters.map(({ id, name, class: cls, level }) => ({ id, name, class: cls, level })),
  get: (id) => characters.find((c) => c.id === id),
  version: (id) => characters.find((c) => c.id === id)?.updatedAt,
  apply: (_id, next) => {
    const errors = validate(next);
    if (errors.length) return { ok: false, errors };
    return { ok: true, version: save(next).updatedAt };
  },
  create: (item) => {
    const id = item.id || item.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    if (characters.some((c) => c.id === id)) return { ok: false, errors: [{ path: "/id", message: "that id is taken" }] };
    const errors = validate({ ...item, id });
    if (errors.length) return { ok: false, errors };
    const saved = save({ ...item, id });
    return { ok: true, id, version: saved.updatedAt };
  },
  remove: (id) => removeCharacter(id),
});

tw.registerTool({
  name: "level_up",
  title: "Level up",
  description: "Level a character up by one, raising their class's main stat by one (max 18).",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  annotations: { readOnlyHint: false, destructiveHint: false },
  execute: ({ id }: { id: string }) => {
    const c = characters.find((x) => x.id === id);
    if (!c) throw new Error(`no character "${id}"`);
    if (c.level >= 20) throw new Error(`${c.name} is already level 20`);
    const main = c.class === "wizard" ? "intelligence" : c.class === "rogue" ? "dexterity" : "strength";
    const saved = save({ ...c, level: c.level + 1, stats: { ...c.stats, [main]: Math.min(18, c.stats[main] + 1) } });
    return { id, level: saved.level, stats: saved.stats };
  },
});

// ── UI ──────────────────────────────────────────────────────────────────────

const connectButton = document.querySelector<HTMLButtonElement>("#connect")!;
connectButton.addEventListener("click", () => tw.openConnectDialog());
tw.subscribe(({ status }) => {
  connectButton.dataset.status = status;
  connectButton.textContent = status === "connected" ? "AI connected" : status === "in-use-elsewhere" ? "AI in another tab" : "Connect AI";
});

document.querySelector("#add")!.addEventListener("click", () => {
  const n = characters.length + 1;
  save({ id: `hero-${Date.now().toString(36)}`, name: `Hero ${n}`, class: "rogue", level: 1, stats: { strength: 10, dexterity: 14, intelligence: 10 }, notes: "", updatedAt: "" });
});

function render(changed?: string) {
  const main = document.querySelector("#characters")!;
  main.replaceChildren(
    ...characters.map((c) => {
      const card = document.createElement("article");
      card.className = c.id === changed ? "card flash" : "card";
      const h2 = document.createElement("h2");
      h2.textContent = `${c.name}, level ${c.level} ${c.class}`;
      const dl = document.createElement("dl");
      for (const [k, v] of [["Strength", c.stats.strength], ["Dexterity", c.stats.dexterity], ["Intelligence", c.stats.intelligence], ["Notes", c.notes || "—"], ["Id", c.id]] as const) {
        const dt = document.createElement("dt");
        dt.textContent = k;
        const dd = document.createElement("dd");
        dd.textContent = String(v);
        dl.append(dt, dd);
      }
      card.append(h2, dl);
      return card;
    }),
  );
}

render();
