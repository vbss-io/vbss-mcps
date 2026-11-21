import { z } from "zod";
import { DIMENSIONS, noticesOf } from "./clarity.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { SafeError, errorResult, messageOf, parseRange, textResult, truncatedResult } from "./util.js";

function resolveProject(config, name) {
  const byKey = config.projects.find((item) => item.key === name);
  if (byKey) return byKey;
  const byLabel = config.projects.filter((item) => item.project === name);
  if (byLabel.length === 1) return byLabel[0];
  const configured = config.projects.map((item) => item.key).join(", ");
  if (byLabel.length > 1) {
    throw new SafeError(`Project label "${name}" matches several projects, use one of: ${configured}`);
  }
  throw new SafeError(`Project "${name}" is not configured. Configured: ${configured}`);
}

export function registerTools(server, { service, config, now = () => new Date() }) {
  const secrets = config.tokens;
  const failure = (error) => errorResult(messageOf(error, secrets));

  server.tool(
    "list_projects",
    "Lists the Clarity projects configured in CLARITY_PROJECTS with the API requests used today, the daily budget and the last collected day. Makes no API request.",
    {},
    async () => {
      try {
        const projects = [];
        for (const entry of config.projects) {
          const status = await service.status(entry);
          projects.push({
            key: entry.key,
            project: entry.project,
            requestsToday: status.requestsToday,
            budget: status.budget,
            budgetLeft: status.budgetLeft,
            hardLimit: status.hardLimit,
            lastCollectedDay: status.lastCollectedDay,
            historyDays: status.historyDays,
          });
        }
        return textResult({ projects });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "live_insights",
    "Live Clarity insights for the last 1 to 3 days with up to 3 dimensions. WARNING: every call spends one of the project's 10 daily API requests (limited by CLARITY_DAILY_BUDGET); with the budget exhausted it answers from the cache of the same query, with a note. Every value is allowlisted before it is returned: rows keep only known numeric fields and dimension values that match a strict shape, anything else becomes a fixed marker (other, (redacted), (invalid url)) or is dropped and counted in dropped. URL values keep only a valid host and slug path segments (query, fragment and ids removed).",
    {
      project: z.string().describe("Project key from CLARITY_PROJECTS or its unique project label"),
      numOfDays: z.number().int().min(1).max(3).default(1).describe("Days back from now: 1, 2 or 3"),
      dimensions: z.array(z.enum(DIMENSIONS)).max(3).default([]).describe("Up to 3 distinct breakdown dimensions"),
    },
    async ({ project, numOfDays, dimensions }) => {
      try {
        const entry = resolveProject(config, project);
        if (new Set(dimensions).size !== dimensions.length) {
          throw new SafeError("dimensions must be distinct");
        }
        const result = await service.fetchInsights(entry, { numOfDays, dimensions });
        const status = await service.status(entry);
        return truncatedResult({
          key: entry.key,
          project: entry.project,
          numOfDays,
          dimensions,
          source: result.source,
          fetchedAt: result.fetchedAt,
          note: result.note,
          warning: "this tool spends the project's daily Clarity API budget",
          budget: { used: status.requestsToday, limit: status.budget, left: status.budgetLeft },
          dropped: result.dropped,
          notices: noticesOf(result.blocks, result.dropped),
          metrics: result.blocks,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "history",
    "Daily entries stored by this MCP for a configured project between from and to (totals and device sessions). Reads the state directory only, no API request. History starts on the first collection day.",
    {
      project: z.string().describe("Project key from CLARITY_PROJECTS or its unique project label"),
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ project, from, to }) => {
      try {
        const entry = resolveProject(config, project);
        const range = parseRange(from, to);
        const { entries, invalid } = await service.history(entry, range);
        const days = Object.keys(entries)
          .sort()
          .map((day) => ({ day, ...entries[day] }));
        return truncatedResult({ key: entry.key, project: entry.project, from: range.from, to: range.to, count: days.length, invalidEntries: invalid, days });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: collects the daily totals once per local day per project (at most 2 requests), reports the token state, budget left and last collected day.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth({ service, config }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot built from the accumulated daily history: sessions, users, bot sessions, pages per session, scroll depth, active engagement time, dead/rage clicks, quick backs, excessive scrolls, script errors, error clicks, and sessions by device. Days without history are unknown. Collects the daily totals once per local day per project.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot({ service, config }, { from, to }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
