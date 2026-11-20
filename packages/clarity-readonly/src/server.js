import fsPromises from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createService } from "./insights.js";
import { createState } from "./state.js";
import { createStore } from "./store.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, fs = fsPromises, now, sleep } = {}) {
  const config = loadConfig(env);
  const clients = Object.fromEntries(
    config.projects.map((entry) => [entry.key, createClient({ token: entry.token, fetchImpl })])
  );
  const store = createStore({ dir: config.stateDir, fs, sleep });
  const state = createState({ store, config, now, legacyFile: config.legacyFile });
  const service = createService({ config, state, clients, now });
  const server = new McpServer({ name: "Clarity Readonly MCP", version: "1.0.0" });
  registerTools(server, { service, config, now });
  return server;
}
