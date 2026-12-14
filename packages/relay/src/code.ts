/**
 * Codes from `npx tabwire-relay code`: a way in for an owner who lost the
 * passphrase, without signing anyone out. The CLI proves the owner through their
 * Cloudflare login, writes the code's hash to OAUTH_KV with a 15-minute expiry,
 * and prints the code. Until it expires, the code works in place of the passphrase
 * on the enroll and sign-in pages, as many times as needed, so one code covers
 * connecting a browser and then an AI app.
 *
 * Each code is tied to the Worker version that was live when it was made: the key
 * hashes that version's id with the code. Changing a secret deploys a new version,
 * so a new passphrase ends every code the moment the old passphrase stops working,
 * however it was changed. Updating the relay ends them too. The version id isn't
 * public (reading it takes access to the Worker), so KV holds nothing that lets
 * someone with access to KV alone make a code, or find one by trying them all.
 *
 * packages/cli/src/code.ts makes the codes: keep the two in step.
 */

/** The passphrase's alphabet: no 0/o, 1/l/i. */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const LENGTH = 8;
export const CODE_MINUTES = 15;
const encoder = new TextEncoder();

/** The code as the CLI wrote it, from what was typed (any case, with or without the dash or spaces), or undefined if it can't be one. */
export function normalizeCode(input: string): string | undefined {
  if (input.length > 64) return undefined;
  const code = input.toLowerCase().replace(/[\s-]/g, "");
  return code.length === LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : undefined;
}

/** The OAUTH_KV key that holds a code made for Worker version `version`. Only its hash is stored. */
export async function codeKey(code: string, version: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`tabwire:code:${version}:${code}`));
  return `tabwire-code:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Whether a typed code is one the CLI wrote for this Worker version (`version`) and that hasn't expired. */
export async function codeIsValid(kv: KVNamespace, typed: string, version: string): Promise<boolean> {
  const code = normalizeCode(typed);
  if (!code) return false;
  return (await kv.get(await codeKey(code, version))) !== null;
}
