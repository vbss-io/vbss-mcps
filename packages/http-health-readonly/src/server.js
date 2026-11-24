import fsPromises from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "./config.js";
import { createHistory } from "./history.js";
import { createProbe } from "./probe.js";
import { createService } from "./service.js";
import { createStore } from "./store.js";
import { registerTools } from "./tools.js";

export function createServer({ env = process.env, request, fs = fsPromises, now, sleep, clock } = {}) {
  const config = loadConfig(env);
  const store = createStore({ dir: config.stateDir, fs, sleep });
  const history = createHistory({ store, timezone: config.timezone, now });
  const service = createService({ config, probe: createProbe({ request, clock }), history, now });
  const server = new McpServer({ name: "HTTP Health Readonly MCP", version: "1.1.0" });
  registerTools(server, { service, config, now });
  return server;
}
