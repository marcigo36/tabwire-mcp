import { DurableObject } from "cloudflare:workers";
import { secretsEqual } from "./crypto";
import type { Env } from "./env";

const LOCKOUT_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;

export type PassphraseCheck =
  | { ok: true }
  | { ok: false; reason: "wrong" }
  | { ok: false; reason: "locked"; retryAfterSec: number }
  | { ok: false; reason: "not-configured" };

/**
 * The relay's single owner: checks the owner passphrase with a global lockout,
 * and remembers which apps exist so `tabwire-relay revoke` can reach them all.
 * One instance, named "owner".
 */
export class Owner extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS apps (app TEXT PRIMARY KEY, first_seen INTEGER NOT NULL);
    `);
  }

  async checkPassphrase(input: string): Promise<PassphraseCheck> {
    const expected = this.env.OWNER_PASSPHRASE;
    if (!expected) return { ok: false, reason: "not-configured" };

    const now = Date.now();
    this.sql.exec("DELETE FROM failures WHERE at < ?", now - LOCKOUT_WINDOW_MS);
    const rows = this.sql.exec<{ n: number; oldest: number | null }>(
      "SELECT COUNT(*) AS n, MIN(at) AS oldest FROM failures",
    ).one();
    if (rows.n >= MAX_FAILURES) {
      const retryAfterSec = Math.ceil(((rows.oldest ?? now) + LOCKOUT_WINDOW_MS - now) / 1000);
      return { ok: false, reason: "locked", retryAfterSec };
    }

    if (await secretsEqual(input, expected)) return { ok: true };
    this.sql.exec("INSERT INTO failures (at) VALUES (?)", now);
    return { ok: false, reason: "wrong" };
  }

  registerApp(app: string): void {
    this.sql.exec("INSERT OR IGNORE INTO apps (app, first_seen) VALUES (?, ?)", app, Date.now());
  }

  listApps(): string[] {
    return this.sql.exec<{ app: string }>("SELECT app FROM apps ORDER BY app").toArray().map((r) => r.app);
  }
}
