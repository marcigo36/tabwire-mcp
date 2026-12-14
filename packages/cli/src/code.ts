import { createHash, randomInt } from "node:crypto";

/**
 * Codes for `tabwire-relay code`: they work in place of the passphrase on the
 * relay's pages for {@link CODE_MINUTES} minutes. packages/relay/src/code.ts
 * checks them: keep the two in step.
 */
export const CODE_MINUTES = 15;

/** The passphrase's alphabet: no 0/o, 1/l/i. */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

/** Two groups of four, easy to type on a phone: about 40 bits, against at most ten guesses per 15 minutes. */
export function generateCode(): string {
  const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return `${group()}-${group()}`;
}

/**
 * The KV key the relay looks the code up by, for the Worker version that's live
 * (`version`): a new passphrase or an update makes a new version and so ends the
 * code. Only the hash is stored, and the version id isn't public, so KV alone
 * gives nobody a code.
 */
export function codeKey(code: string, version: string): string {
  const normalized = code.toLowerCase().replace(/[\s-]/g, "");
  return `tabwire-code:${createHash("sha256").update(`tabwire:code:${version}:${normalized}`).digest("hex")}`;
}
