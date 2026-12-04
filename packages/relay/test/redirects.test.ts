import { describe, expect, it } from "vitest";
import { formActionSource, redirectTarget } from "../src/redirects";

describe("which clients can sign in", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", "Claude"],
    ["https://claude.com/api/mcp/auth_callback", "Claude"],
    ["https://chatgpt.com/connector_platform_oauth_redirect", "ChatGPT"],
    ["https://chatgpt.com/connector/oauth/abc_123-XYZ", "ChatGPT"],
    ["https://vscode.dev/redirect", "VS Code"],
    ["https://insiders.vscode.dev/redirect", "VS Code"],
    ["cursor://anysphere.cursor-mcp/oauth/callback", "Cursor"],
    ["http://127.0.0.1:33418/callback", "a program on this computer"],
    ["http://localhost:8787/callback", "a program on this computer"],
    ["http://[::1]:5000/", "a program on this computer"],
  ])("signs in %s", (uri, name) => {
    expect(redirectTarget(uri, undefined)?.name).toBe(name);
  });

  it.each([
    "https://evil.example/callback",
    "https://claude.ai.evil.example/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/../../evil",
    "https://chatgpt.com/somewhere-else",
    "http://claude.ai/api/mcp/auth_callback",
    "https://localhost/callback",
    "microsoft-edge:https://evil.example/",
    "intent://evil.example/#Intent;scheme=https;end",
    "web+evil://callback",
    "cursor://someone-else/oauth/callback",
    "javascript:alert(1)",
    "not a url",
  ])("refuses %s", (uri) => {
    expect(redirectTarget(uri, undefined)).toBeUndefined();
  });

  it("adds the owner's own addresses", () => {
    expect(redirectTarget("https://agent.example/cb", "https://other.example/cb, https://agent.example/cb")).toEqual({ name: "agent.example", kind: "owner" });
    expect(redirectTarget("https://agent.example/cb2", "https://agent.example/cb")).toBeUndefined();
  });
});

describe("the consent page's form-action source", () => {
  it.each([
    ["https://claude.ai/api/mcp/auth_callback", "https:"],
    ["http://127.0.0.1:33418/callback", "http://127.0.0.1:33418"],
    ["http://localhost:8787/callback", "http://localhost:8787"],
    // CSP can't name an IPv6 host.
    ["http://[::1]:5000/", "http:"],
    ["cursor://anysphere.cursor-mcp/oauth/callback", "cursor:"],
  ])("lets the redirect to %s through with %s", (uri, source) => {
    expect(formActionSource(uri)).toBe(source);
  });
});
