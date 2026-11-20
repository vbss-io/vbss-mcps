import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createStateStore } from "./state.js";
import { createTiktokApi } from "./tiktok.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, now, sleep, fs } = {}) {
  const config = loadConfig(env);
  const store = createStateStore({ path: config.stateFile, ...(fs ? { fs } : {}), ...(sleep ? { sleep } : {}) });
  const client = createClient({ secrets: config.secrets, fetchImpl, sleep });
  const api = createTiktokApi({ config, store, client, now });
  const server = new McpServer({ name: "TikTok Readonly MCP", version: "1.0.0" });
  registerTools(server, { api, store, config, now });
  return server;
}
