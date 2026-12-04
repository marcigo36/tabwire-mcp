import type { CallToolResult, CallingClient, JsonObject, ToolSpec } from "@tabwire/page/protocol";
import { keyedHash } from "./crypto";
import type { AppHub } from "./hub";
import type { Owner, PassphraseCheck } from "./owner";

export interface Env {
  APP_HUB: DurableObjectNamespace<AppHub>;
  OWNER: DurableObjectNamespace<Owner>;
  OAUTH_KV: KVNamespace;
  /**
   * The one key to this relay: enrolls browsers and signs in AI clients. A Worker
   * secret. Every enrollment and client grant is bound to it, so changing it
   * locks everyone out until they connect again with the new one.
   */
  OWNER_PASSPHRASE?: string;
  /** Extra OAuth redirect URIs to allow, comma-separated (for clients beyond the known ones in redirects.ts). */
  ALLOWED_REDIRECT_URIS?: string;
  /** How long a call waits for the app's tab, in seconds (default 90, at most 240). */
  TAB_WAIT_SECONDS?: string;
}

/** What the authorization stores with each grant; arrives as `ctx.props` on MCP requests. */
export interface GrantProps {
  app: string;
  clientName: string;
  /** {@link passphraseStamp} when the grant was made: a new passphrase invalidates the grant. */
  stamp: string;
}

let stampCache: { passphrase: string; stamp: Promise<string> } | undefined;

/**
 * Binds a client's grant to the current passphrase without storing the
 * passphrase. Only call it when OWNER_PASSPHRASE is set.
 */
export function passphraseStamp(env: Env): Promise<string> {
  const passphrase = requirePassphrase(env);
  if (stampCache?.passphrase !== passphrase) stampCache = { passphrase, stamp: keyedHash(passphrase, "tabwire:client-grant") };
  return stampCache.stamp;
}

/** How an enrollment token is stored: keyed by the passphrase, so a new passphrase voids every enrollment. */
export function enrollmentHash(env: Env, token: string): Promise<string> {
  return keyedHash(requirePassphrase(env), `tabwire:enrollment:${token}`);
}

function requirePassphrase(env: Env): string {
  if (!env.OWNER_PASSPHRASE) throw new Error("OWNER_PASSPHRASE is not set");
  return env.OWNER_PASSPHRASE;
}

/** Changes only when the Worker code changes. Pages state the minimum they need. */
export const RELAY_VERSION = 1;

/**
 * The RPC surface of an app's hub. Declared by hand: deriving it from the
 * class makes `Rpc.Result` recurse through the JSON types too deeply for tsc.
 */
export interface HubStub {
  fetch(request: Request): Promise<Response>;
  describe(): Promise<{ title: string | undefined; tools: ToolSpec[] }>;
  callTool(name: string, args: JsonObject, client: CallingClient, app: string): Promise<CallToolResult>;
  enroll(origin: string): Promise<string>;
  enrolledOrigins(): Promise<string[]>;
}

export interface OwnerStub {
  checkPassphrase(input: string): Promise<PassphraseCheck>;
  allowRegistration(): Promise<boolean>;
}

export function hubFor(env: Env, app: string): HubStub {
  return env.APP_HUB.get(env.APP_HUB.idFromName(app)) as unknown as HubStub;
}

export function ownerOf(env: Env): OwnerStub {
  return env.OWNER.get(env.OWNER.idFromName("owner")) as unknown as OwnerStub;
}
