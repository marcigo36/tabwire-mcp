// An ordinary MCP server over stdio, as one might run at home. Used by page-e2e.test.ts.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "home", version: "1.0.0" });
server.registerTool("greet", { description: "Greet from this process", inputSchema: { name: z.string() } }, async ({ name }) => ({
  content: [{ type: "text", text: `Hello ${name}, from process ${process.pid}` }],
}));
server.registerResource("status", "home://status", { mimeType: "text/plain" }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: "All good" }] }));
await server.connect(new StdioServerTransport());
