import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, now, sleep } = {}) {
  const config = loadConfig(env);
  const clients = {};
  for (const account of config.accounts) {
    clients[account.key] = createClient({ apiKey: account.apiKey, apiVersion: config.apiVersion, fetchImpl, sleep });
  }
  const server = new McpServer({ name: "Stripe Readonly MCP", version: "1.1.1" });
  registerTools(server, { config, clients, now });
  return server;
}
