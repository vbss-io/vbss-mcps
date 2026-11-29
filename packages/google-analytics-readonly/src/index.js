#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, SCOPE } from "./config.js";
import { createTokenProvider } from "./google-auth.js";
import { createGoogleClient } from "./http.js";
import { registerTools } from "./tools.js";

const config = loadConfig();
const now = () => new Date();
const auth = createTokenProvider({ credentialsPath: config.credentialsPath, scope: SCOPE, fetchImpl: fetch, now });
const client = createGoogleClient({ auth, fetchImpl: fetch, now: () => now().getTime() });

const server = new McpServer({
  name: "Google Analytics Readonly MCP",
  version: "1.1.1",
});

registerTools(server, { config, auth, client, now });

const transport = new StdioServerTransport();
await server.connect(transport);
