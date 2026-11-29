import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createStore } from "./store.js";
import { createTiktokApi } from "./tiktok.js";
import { createTokenManager } from "./token.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, now, sleep, fs } = {}) {
  const config = loadConfig(env);
  const client = createClient({ secrets: config.secrets, fetchImpl, sleep });
  const clock = now ?? (() => new Date());
  const store = createStore({ dir: config.stateDir, ...(fs ? { fs } : {}), ...(sleep ? { sleep } : {}), now: () => clock().getTime() });
  const tokens = createTokenManager({ store, client, config, now: clock });
  const api = createTiktokApi({ config, tokens, client, now: clock });
  const server = new McpServer({ name: "TikTok Readonly MCP", version: "1.1.1" });
  registerTools(server, { api, store, tokens, config, now });
  return server;
}
