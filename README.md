# VBSS MCPs

Public, reusable MCP (Model Context Protocol) servers by VBSS. Each server is published on npm under the `@vbss-ai` scope and runs over stdio through `npx`, so there is nothing to clone or install.

## Packages

| Package | Description | Node |
| ------- | ----------- | ---- |
| [`@vbss-ai/mcp-azure-readonly`](packages/azure-readonly) | Read-only multi-org Azure inventory, costs, metrics | 22+ |
| [`@vbss-ai/mcp-mongodb-readonly`](packages/mongodb-readonly) | Read-only multi-org MongoDB / Cosmos Mongo API | 20+ |
| [`@vbss-ai/mcp-mysql-readonly`](packages/mysql-readonly) | Read-only multi-org MySQL reports/KPIs | 20+ |
| [`@vbss-ai/mcp-postgres-readonly`](packages/postgres-readonly) | Read-only multi-org PostgreSQL reports/KPIs | 20+ |
| [`@vbss-ai/mcp-local-data-readonly`](packages/local-data-readonly) | Read-only datasets from a local folder of CSV/JSON exports | 22+ |
| [`@vbss-ai/mcp-cloudflare-readonly`](packages/cloudflare-readonly) | Read-only Cloudflare zone traffic analytics | 22+ |
| [`@vbss-ai/mcp-vercel-readonly`](packages/vercel-readonly) | Read-only Vercel projects and deployments | 22+ |
| [`@vbss-ai/mcp-google-analytics-readonly`](packages/google-analytics-readonly) | Read-only GA4 Data API reports | 22+ |
| [`@vbss-ai/mcp-search-console-readonly`](packages/search-console-readonly) | Read-only Google Search Console search analytics | 22+ |
| [`@vbss-ai/mcp-stripe-readonly`](packages/stripe-readonly) | Read-only Stripe revenue, fees, payouts and subscriptions | 22+ |
| [`@vbss-ai/mcp-instagram-readonly`](packages/instagram-readonly) | Read-only Instagram professional account insights | 22+ |
| [`@vbss-ai/mcp-tiktok-readonly`](packages/tiktok-readonly) | Read-only TikTok account and video stats | 22+ |
| [`@vbss-ai/mcp-clarity-readonly`](packages/clarity-readonly) | Read-only Microsoft Clarity behaviour insights | 22+ |
| [`@vbss-ai/mcp-http-health-readonly`](packages/http-health-readonly) | Read-only uptime, latency and TLS checks of public endpoints | 22+ |
| [`@vbss-ai/mcp-github-readonly`](packages/github-readonly) | Read-only GitHub CI, security alerts and activity | 22+ |

## Usage

Add the server to your MCP client config (for Claude Code, the project `.mcp.json` or `~/.claude.json`):

```json
{
  "mcpServers": {
    "postgres-readonly": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@vbss-ai/mcp-postgres-readonly"],
      "env": {
        "PG_ORGS": "acme",
        "PG_ACME_URL": "postgres://readonly:password@db.acme.com:5432/postgres"
      }
    }
  }
}
```

On Windows, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "@vbss-ai/mcp-<name>"]`. Each package README lists its environment variables and tools.

## Alternative: run from a local clone

To run without npm, for example to try a change, clone the repository and install the dependencies:

```bash
git clone https://github.com/vbss-io/vbss-mcps.git
cd vbss-mcps
pnpm install
```

Then point your MCP client at the server file, using the absolute path of the clone:

```json
{
  "mcpServers": {
    "postgres-readonly": {
      "type": "stdio",
      "command": "node",
      "args": [
        "/path/to/vbss-mcps/packages/postgres-readonly/src/index.js"
      ],
      "env": {
        "PG_ORGS": "acme",
        "PG_ACME_URL": "postgres://readonly:password@db.acme.com:5432/postgres"
      }
    }
  }
}
```

On Windows, use forward slashes in the path (`C:/Users/you/vbss-mcps/...`). The variables can also live in a `.env` file inside the package folder, which the server reads on startup.

To check that the configuration loads without errors, run it from the terminal. The server stays silent waiting for a client; `Ctrl+C` stops it.

```bash
pnpm --filter @vbss-ai/mcp-postgres-readonly start
# or
node packages/postgres-readonly/src/index.js
```

## CC Hub presets

The [`presets`](presets) folder has one ready-made source preset for CC Hub per package that implements the CC Hub source contract (`source_health` and `source_snapshot`). A preset lists the command, the collect defaults, every environment variable (where to get it, whether it is required or secret) and the steps to finish the setup, so you can create a source without reading the package README first. `mysql-readonly` and `postgres-readonly` do not implement the contract and have no preset.

To use them:

- Clone this repository or download the `presets` folder.
- In CC Hub open Operations > Setup > Settings and add the absolute path of the `presets` folder under Preset folders.
- Choose New source and pick a preset. Follow its steps, create the env file template, fill in the values yourself and point the source at that file.

Presets:

- `azure-readonly`: Azure costs, forecast, credit, Key Vault expiry, OpenAI usage, VM metrics and quotas
- `clarity-readonly`: Microsoft Clarity behaviour insights, accumulated daily
- `cloudflare-readonly`: Cloudflare zone traffic, per-host traffic, security events, certificates and R2
- `github-readonly`: GitHub Actions results, security alerts and repository activity
- `google-analytics-readonly`: GA4 users, sessions, engagement and key events
- `http-health-readonly`: uptime, latency and TLS expiry of public HTTPS endpoints
- `instagram-readonly`: Instagram professional account insights
- `local-data-readonly`: monthly totals from CSV and JSON exports in a local folder
- `mongodb-readonly`: aggregated MongoDB metrics from a metrics file
- `search-console-readonly`: Google Search Console clicks, impressions and indexing checks
- `stripe-readonly`: Stripe revenue, fees, payouts, subscriptions and MRR
- `tiktok-readonly`: TikTok account and video stats
- `vercel-readonly`: Vercel deployments, Web Analytics, billing, domains and observability

## Layout

```md
packages/
  <name>/
    package.json   -- "name": "@vbss-ai/mcp-<name>", "bin", "mcp": { label, toolPattern }
    src/
      index.js     -- entrypoint (stdio MCP server)
      ...
    README.md
```

## Support

These servers are free and MIT licensed. If they save you time, you can help keep them maintained:

- Buy me a coffee: [buymeacoffee.com/vbss.io](https://www.buymeacoffee.com/vbss.io)
- GitHub Sponsors: [github.com/sponsors/vbss-io](https://github.com/sponsors/vbss-io)

## License

[MIT](LICENSE)
