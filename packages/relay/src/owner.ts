import { DurableObject } from "cloudflare:workers";
import { codeIsValid, normalizeCode } from "./code";
import { secretsEqual } from "./crypto";
import type { Env, OwnerStub } from "./env";

const LOCKOUT_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES = 10;
const ASSERTION_KEEP_MS = 61 * 60_000;

/** What the owner typed: the passphrase, or a code from `npx tabwire-relay code`. */
export type OwnerKey = { passphrase: string } | { code: string };

export type OwnerCheck =
  | { ok: true }
  | { ok: false; reason: "wrong-passphrase" | "wrong-code" }
  | { ok: false; reason: "locked"; retryAfterSec: number }
  | { ok: false; reason: "not-configured" };

/** No passphrase is this long; longer input is refused before it's sent to the Owner or hashed. */
const MAX_PASSPHRASE_CHARS = 1_024;

/**
 * Checks what the owner typed, refusing input no passphrase or code could be before
 * it reaches the Owner. Those refusals aren't counted toward the lockout: a code
 * mistyped to the wrong length or with a letter no code has (0, o, 1, l, i) can't
 * be right, and shouldn't cost one of the ten tries.
 */
export function checkOwnerKey(owner: OwnerStub, key: OwnerKey): Promise<OwnerCheck> {
  if ("code" in key && !normalizeCode(key.code)) return Promise.resolve({ ok: false, reason: "wrong-code" });
  if ("passphrase" in key && key.passphrase.length > MAX_PASSPHRASE_CHARS) return Promise.resolve({ ok: false, reason: "wrong-passphrase" });
  return owner.checkOwner(key);
}

/**
 * The owner key a form sent: the code when "I lost my passphrase" is ticked
 * (`lost`), else the passphrase, whatever the other field holds. A password
 * manager may fill an old passphrase in beside a code, and a code typed before
 * switching back to the passphrase is still sent. Undefined when the field in
 * use is empty.
 */
export function ownerKeyFrom(lost: boolean, passphrase: unknown, code: unknown): OwnerKey | undefined {
  if (lost) return typeof code === "string" && code.trim() ? { code } : undefined;
  return typeof passphrase === "string" && passphrase ? { passphrase } : undefined;
}

/** What to say when the field in use was left empty, and which field that is. */
export function missingKey(lost: boolean): { message: string; field: "passphrase" | "code" } {
  return lost ? { message: "Enter the code.", field: "code" } : { message: "Enter your passphrase.", field: "passphrase" };
}

/** Which field a refusal goes under: the one that was used, since the page shows one at a time. */
export function refusedField(key: OwnerKey): "passphrase" | "code" {
  return "code" in key ? "code" : "passphrase";
}

/** What to tell the person typing the passphrase or code when it's refused, and the HTTP status. */
export function ownerRefusal(check: Exclude<OwnerCheck, { ok: true }>): { message: string; status: number } {
  switch (check.reason) {
    case "wrong-passphrase":
      return { message: "That passphrase isn't right.", status: 401 };
    case "wrong-code":
      // Wrong, expired, or ended by a new passphrase or an update: a new code is the way on in each case.
      return { message: "That code isn't right or has run out. Run npx tabwire-relay code for a new one.", status: 401 };
    case "locked":
      return { message: `Too many wrong tries. Try again in ${Math.ceil(check.retryAfterSec / 60)} min.`, status: 429 };
    case "not-configured":
      return { message: "This relay has no owner passphrase yet. Run npx tabwire-relay deploy again.", status: 503 };
  }
}

/**
 * The relay's single owner: checks the owner passphrase, or a code from the
 * CLI, with a global lockout, and keeps client-assertion replay records. One
 * instance, named "owner".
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

  /**
   * Checks the passphrase, or a code. Wrong codes count toward the same lockout
   * as wrong passphrases. A relay without a passphrase takes no codes either:
   * every enrollment and grant is bound to the passphrase.
   */
  async checkOwner(key: OwnerKey): Promise<OwnerCheck> {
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

    if ("code" in key) {
      // Other requests would run while this one waits on KV, and a burst of guesses could
      // all pass the count above meanwhile: hold them back until KV answers. If KV fails,
      // the object restarts, which loses nothing (the count is in storage). The version
      // comes from this object's own env, like the passphrase below, so a new passphrase
      // and a new version arrive together.
      const valid = await this.ctx.blockConcurrencyWhile(() => codeIsValid(this.env.OAUTH_KV, key.code, this.env.CF_VERSION_METADATA.id));
      if (valid) return { ok: true };
      this.sql.exec("INSERT INTO failures (at) VALUES (?)", now);
      return { ok: false, reason: "wrong-code" };
    }
    if (await secretsEqual(key.passphrase, expected)) return { ok: true };
    this.sql.exec("INSERT INTO failures (at) VALUES (?)", now);
    return { ok: false, reason: "wrong-passphrase" };
  }
}
