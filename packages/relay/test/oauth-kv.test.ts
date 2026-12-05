import { describe, expect, it } from "vitest";
import { withOAuthKv, type Env } from "../src/env";

describe("the OAuth library's KV", () => {
  it("drops deletes of client metadata copies, which the relay never stores", async () => {
    const deleted: string[] = [];
    const kv = {
      delete: async (key: string) => void deleted.push(key),
      get: async (key: string) => `value of ${key}`,
    } as unknown as KVNamespace;
    const env = withOAuthKv({ OAUTH_KV: kv } as Env);
    await env.OAUTH_KV.delete("cimd:abc");
    await env.OAUTH_KV.delete("grant:owner:1");
    expect(deleted).toEqual(["grant:owner:1"]);
    expect(await env.OAUTH_KV.get("token:x")).toBe("value of token:x");
  });

  it("keeps client-assertion replay records in the Owner Durable Object, not in KV", async () => {
    const kvWrites: string[] = [];
    const kv = { put: async (key: string) => void kvWrites.push(key), get: async () => null } as unknown as KVNamespace;
    const seen = new Set<string>();
    const owner = {
      claimAssertion: async (key: string) => {
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
      },
    };
    const OWNER = { idFromName: () => "owner", get: () => owner } as unknown as Env["OWNER"];
    const env = withOAuthKv({ OAUTH_KV: kv, OWNER } as Env);
    const key = "client-assertion-jti:abc";
    // The library's get-then-put: the get claims the key, the put does nothing, a replay is refused.
    expect(await env.OAUTH_KV.get(key)).toBeNull();
    await env.OAUTH_KV.put(key, "1", { expirationTtl: 300 });
    expect(await env.OAUTH_KV.get(key)).toBe("1");
    await env.OAUTH_KV.put("grant:owner:1", "{}");
    expect(kvWrites).toEqual(["grant:owner:1"]);
  });

});
