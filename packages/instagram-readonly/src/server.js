import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createStore } from "./store.js";
import { createTokenManager } from "./token.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, fs, now = () => new Date(), sleep } = {}) {
  const config = loadConfig(env);
  const client = createClient({ fetchImpl, version: config.apiVersion, sleep });
  const store = createStore({ dir: config.stateDir, legacyFile: config.legacyStateFile, fs, sleep, now: () => now().getTime() });
  const tokens = createTokenManager({ store, client, now });
  const server = new McpServer({ name: "Instagram Readonly MCP", version: "1.0.0" });
  registerTools(server, { ctx: { client, config, store, tokens }, now });
  return server;
}
