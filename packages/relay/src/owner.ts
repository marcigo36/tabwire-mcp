import { DurableObject } from "cloudflare:workers";
import { secretsEqual } from "./crypto";
import type { Env } from "./env";

const LOCKOUT_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;
const ASSERTION_KEEP_MS = 61 * 60_000;

export type PassphraseCheck =
  | { ok: true }
  | { ok: false; reason: "wrong" }
  | { ok: false; reason: "locked"; retryAfterSec: number }
  | { ok: false; reason: "not-configured" };

/** No passphrase is this long; longer input is refused before it's sent to the Owner or hashed. */
export const MAX_PASSPHRASE_CHARS = 1_024;

/** What to tell the person typing the passphrase when it's refused, and the HTTP status. */
export function passphraseRefusal(check: Exclude<PassphraseCheck, { ok: true }>): { message: string; status: number } {
  switch (check.reason) {
    case "wrong":
      return { message: "That passphrase isn't right.", status: 401 };
    case "locked":
      return { message: `Too many wrong passphrases. Try again in ${Math.ceil(check.retryAfterSec / 60)} min.`, status: 429 };
    case "not-configured":
      return { message: "This relay has no owner passphrase yet. Run npx tabwire-relay deploy again.", status: 503 };
  }
}

/**
 * The relay's single owner: checks the owner passphrase with a global lockout,
 * and keeps client-assertion replay records. One instance, named "owner".
 */
export class Owner extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS failures (at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS assertions (key TEXT PRIMARY KEY, until INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS assertions_until ON assertions (until);
    `);
  }

  /**
   * The OAuth library's replay check for a client assertion (a signed JWT some
   * clients sign in with), kept here instead of in KV: anyone can mint assertions,
   * and each would cost one of KV's 1,000 daily writes. Checks and records in one
   * step, so two requests can't both pass with the same assertion. True when the
   * assertion was seen before and must be refused.
   * Every query uses an index, so the cost doesn't grow with the records kept.
   */
  claimAssertion(key: string): boolean {
    const now = Date.now();
    this.sql.exec("DELETE FROM assertions WHERE until < ?", now);
    if (this.sql.exec("SELECT 1 FROM assertions WHERE key = ?", key).toArray().length > 0) return true;
    // Kept as long as an assertion can live: the library allows an hour, plus a minute of clock skew.
    this.sql.exec("INSERT INTO assertions (key, until) VALUES (?, ?)", key, now + ASSERTION_KEEP_MS);
    return false;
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
}
