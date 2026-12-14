import type { CallMethod, CallToolResult, CallingClient, Catalog, JsonObject } from "@tabwire/page/protocol";
import { keyedHash } from "./crypto";
import type { AppHub, Answer, CallKeys } from "./hub";
import type { Owner, OwnerCheck, OwnerKey } from "./owner";

export interface Env {
  APP_HUB: DurableObjectNamespace<AppHub>;
  OWNER: DurableObjectNamespace<Owner>;
  OAUTH_KV: KVNamespace;
  /** The Worker version that's running. Codes from `tabwire-relay code` are tied to it. */
  CF_VERSION_METADATA: WorkerVersionMetadata;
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
export const RELAY_VERSION = 2;

/**
 * The RPC surface of an app's hub. Declared by hand: deriving it from the
 * class makes `Rpc.Result` recurse through the JSON types too deeply for tsc.
 */
export interface HubStub {
  fetch(request: Request): Promise<Response>;
  describe(): Promise<{ title: string | undefined; catalog: Catalog }>;
  /** `keys` name the call for cancelCall. */
  callTool(keys: CallKeys, name: string, args: JsonObject, client: CallingClient, app: string, schema: string): Promise<CallToolResult>;
  request(keys: CallKeys, method: Exclude<CallMethod, "tools/call">, params: JsonObject, client: CallingClient, app: string): Promise<Answer>;
  cancelCall(key: string): Promise<void>;
  enroll(origin: string): Promise<string>;
}

export interface OwnerStub {
  checkOwner(key: OwnerKey): Promise<OwnerCheck>;
  claimAssertion(key: string): Promise<boolean>;
}

/** The OAuth library's key prefix for client-assertion replay records. */
const ASSERTION_PREFIX = "client-assertion-jti:";

/**
 * OAUTH_KV as the OAuth library sees it. KV's free plan allows 1,000 writes and
 * 1,000 deletes a day; once they're used up, sign-ins and token refreshes fail.
 * Two library paths a stranger can trigger at will are taken off KV:
 * - With clientIdMetadataDocumentFallback off, the relay never stores client
 *   metadata documents ("cimd:" keys), yet the library deletes one whenever a
 *   client's metadata URL answers 410. Those deletes are dropped.
 * - Client assertions (signed JWTs a client can sign in with) each get a replay
 *   record once their signature checks out, before the authorization code is
 *   looked at; the client chooses its own keys, so anyone can mint them. The
 *   check and the record are one atomic step in the Owner Durable Object: the
 *   library's `get` claims the key, and its `put` that follows does nothing.
 */
export function withOAuthKv(env: Env): Env {
  const kv = env.OAUTH_KV;
  const owner = () => ownerOf(env);
  const guarded = new Proxy(kv, {
    get(target, prop) {
      if (prop === "delete") return (key: string) => (key.startsWith("cimd:") ? Promise.resolve() : target.delete(key));
      if (prop === "get") {
        return (key: string, ...rest: unknown[]) =>
          key.startsWith(ASSERTION_PREFIX) ? owner().claimAssertion(key).then((refused) => (refused ? "1" : null)) : (target.get as (...args: unknown[]) => unknown)(key, ...rest);
      }
      if (prop === "put") {
        return (key: string, value: unknown, putOptions?: unknown) =>
          key.startsWith(ASSERTION_PREFIX) ? Promise.resolve() : target.put(key, value as string, putOptions as KVNamespacePutOptions);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, OAUTH_KV: guarded };
}

export function hubFor(env: Env, app: string): HubStub {
  return env.APP_HUB.get(env.APP_HUB.idFromName(app)) as unknown as HubStub;
}

export function ownerOf(env: Env): OwnerStub {
  return env.OWNER.get(env.OWNER.idFromName("owner")) as unknown as OwnerStub;
}
