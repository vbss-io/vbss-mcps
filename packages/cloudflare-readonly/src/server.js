import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, now, sleep } = {}) {
  const config = loadConfig(env);
  const client = createClient({ token: config.token, restToken: config.restToken, fetchImpl, sleep });
  const server = new McpServer({ name: "Cloudflare Readonly MCP", version: "1.1.0" });
  registerTools(server, { client, config, now });
  return server;
}
