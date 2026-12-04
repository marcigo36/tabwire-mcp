import type { CallToolResult, CallingClient, JsonObject, ToolSpec } from "@tabwire/page/protocol";
import type { AppHub, HubStatus } from "./hub";
import type { Owner, PassphraseCheck } from "./owner";

export interface Env {
  APP_HUB: DurableObjectNamespace<AppHub>;
  OWNER: DurableObjectNamespace<Owner>;
  OAUTH_KV: KVNamespace;
  /** The one key to this relay: enrolls browsers and authorizes Claude. A Worker secret. */
  OWNER_PASSPHRASE?: string;
  /** Extra OAuth redirect URIs to allow, comma-separated (for clients beyond Claude's). */
  ALLOWED_REDIRECT_URIS?: string;
}

/** What the authorization stores with each grant; arrives as `ctx.props` on MCP requests. */
export interface GrantProps {
  app: string;
  clientName: string;
}

/** Changes only when the Worker code changes. Pages state the minimum they need. */
export const RELAY_VERSION = 1;
export const RELAY_PACKAGE_VERSION = "0.1.0";

/**
 * The RPC surface of an app's hub. Declared by hand: deriving it from the
 * class makes `Rpc.Result` recurse through the JSON types too deeply for tsc.
 */
export interface HubStub {
  fetch(request: Request): Promise<Response>;
  listTools(): Promise<ToolSpec[]>;
  appTitle(): Promise<string | undefined>;
  callTool(name: string, args: JsonObject, client: CallingClient, app: string): Promise<CallToolResult>;
  enroll(origin: string, label: string): Promise<string>;
  enrolledOrigins(): Promise<string[]>;
  revokeAll(): Promise<void>;
  status(): Promise<HubStatus>;
}

export interface OwnerStub {
  checkPassphrase(input: string): Promise<PassphraseCheck>;
  registerApp(app: string): Promise<void>;
  listApps(): Promise<string[]>;
}

export function hubFor(env: Env, app: string): HubStub {
  return env.APP_HUB.get(env.APP_HUB.idFromName(app)) as unknown as HubStub;
}

export function ownerOf(env: Env): OwnerStub {
  return env.OWNER.get(env.OWNER.idFromName("owner")) as unknown as OwnerStub;
}
