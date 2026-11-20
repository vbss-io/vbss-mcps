import fsPromises from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createClient } from "./client.js";
import { loadConfig } from "./config.js";
import { createService } from "./insights.js";
import { createStore } from "./store.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, fetchImpl = globalThis.fetch, fs = fsPromises, now, sleep } = {}) {
  const config = loadConfig(env);
  const clients = Object.fromEntries(
    config.projects.map((entry) => [entry.key, createClient({ token: entry.token, fetchImpl })])
  );
  const store = createStore({ file: config.stateFile, fs, now, sleep });
  const service = createService({ config, store, clients, now });
  const server = new McpServer({ name: "Clarity Readonly MCP", version: "1.0.0" });
  registerTools(server, { service, config, now });
  return server;
}
