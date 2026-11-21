import { z } from "zod";
import { SEVERITIES, fetchActionsUsage, fetchCodeScanningOpen, fetchDependabotOpen, fetchRepo } from "./github.js";
import { activityByWindow, loadActivity, loadRunWindows, runWindowCompleteness, summarizeRuns } from "./metrics.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { dayOf, errorClass, errorResult, monthWindows, parseRange, textResult, truncatedResult } from "./util.js";

function resolveRepo(config, name) {
  const lower = String(name).toLowerCase();
  const byKey = config.repos.find((item) => item.key.toLowerCase() === lower);
  if (byKey) return byKey;
  const byName = config.repos.filter((item) => item.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0];
  const configured = config.repos.map((item) => item.key).join(", ");
  if (byName.length > 1) {
    throw new Error(`Repository "${name}" matches several repositories, use one of: ${configured}`);
  }
  throw new Error(`Repository "${name}" is not configured. Configured: ${configured}`);
}

async function settled(task, permission) {
  try {
    return { ok: true, value: await task() };
  } catch (error) {
    return { ok: false, error: errorClass(error, { permission }) };
  }
}

function alertSection(result) {
  if (!result.ok) return { available: false, error: result.error };
  return { available: true, open: result.value.total, bySeverity: result.value.counts, truncated: result.value.truncated };
}

export function registerTools(server, { client, config, now = () => new Date() }) {
  const tool = (name, description, schema, handler) =>
    server.tool(name, description, schema, (args) => {
      client.startRun();
      return handler(args);
    });
  const failure = (error) => errorResult(errorClass(error) === "internal error" ? String(error?.message ?? error) : errorClass(error));

  tool(
    "list_repos",
    "Lists the repositories configured in GITHUB_REPOS with default branch, visibility, archived flag and last push. Only configured repositories are returned.",
    {},
    async () => {
      const repos = [];
      for (const entry of config.repos) {
        const result = await settled(() => fetchRepo(client, entry), "metadata");
        repos.push({ repo: entry.key, project: entry.project, ...(result.ok ? result.value : { error: result.error }) });
      }
      return textResult({ repos });
    }
  );

  tool(
    "workflow_runs_summary",
    "GitHub Actions runs of a configured repository in a date range: runs by conclusion and workflow name, success rate and median duration, per month and overall. Shows workflow names only, no authors or commit data.",
    {
      repo: z.string().describe("Repository owner/name from GITHUB_REPOS (or its unique short name)"),
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ repo, from, to }) => {
      try {
        const entry = resolveRepo(config, repo);
        const range = parseRange(from, to);
        const windows = monthWindows(range.from, range.to);
        const today = dayOf(now().getTime(), config.timeZone);
        const loaded = await loadRunWindows(client, entry, windows, { today, timeZone: config.timeZone });
        const months = loaded.map((item) => ({
          month: item.window.key,
          from: item.window.from,
          to: item.window.to,
          completeness: runWindowCompleteness(item, today),
          ...(item.state === "ok" ? { summary: summarizeRuns(item.runs), sampled: item.truncated, totalRuns: item.totalCount } : {}),
          ...(item.error !== null ? { error: item.error } : {}),
        }));
        const allRuns = loaded.filter((item) => item.state === "ok").flatMap((item) => item.runs);
        return truncatedResult({
          repo: entry.key,
          project: entry.project,
          timeZone: config.timeZone,
          overall: summarizeRuns(allRuns),
          months,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  tool(
    "security_alerts_summary",
    "Open Dependabot and code scanning alert counts by severity for one configured repository (or all of them). Counts only, never alert details. A repository without the feature enabled reports it as unavailable.",
    {
      repo: z.string().optional().describe("Repository owner/name from GITHUB_REPOS; omit for every configured repository"),
    },
    async ({ repo }) => {
      try {
        const entries = repo === undefined ? config.repos : [resolveRepo(config, repo)];
        const repos = [];
        for (const entry of entries) {
          const dependabot = await settled(() => fetchDependabotOpen(client, entry), "dependabot alerts");
          const codeScanning = await settled(() => fetchCodeScanningOpen(client, entry), "code scanning alerts");
          repos.push({
            repo: entry.key,
            project: entry.project,
            dependabot: alertSection(dependabot),
            codeScanning: alertSection(codeScanning),
          });
        }
        return textResult({ severities: SEVERITIES, asOf: now().toISOString(), repos });
      } catch (error) {
        return failure(error);
      }
    }
  );

  tool(
    "activity_summary",
    "Per month activity of a configured repository: commits on the default branch, pull requests opened and merged, issues opened and closed. Counts only, no author identities, titles or messages.",
    {
      repo: z.string().describe("Repository owner/name from GITHUB_REPOS (or its unique short name)"),
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ repo, from, to }) => {
      try {
        const entry = resolveRepo(config, repo);
        const range = parseRange(from, to);
        const windows = monthWindows(range.from, range.to);
        const today = dayOf(now().getTime(), config.timeZone);
        const activity = await loadActivity(client, entry, range, { today, timeZone: config.timeZone });
        const rows = activityByWindow(activity, windows, { today, timeZone: config.timeZone });
        const errors = Object.fromEntries(Object.entries(activity).filter(([, item]) => item.error !== null).map(([name, item]) => [name, item.error]));
        return truncatedResult({
          repo: entry.key,
          project: entry.project,
          timeZone: config.timeZone,
          errors,
          months: rows.map(({ window, ...cells }) => ({ month: window.key, from: window.from, to: window.to, ...cells })),
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  tool(
    "actions_usage",
    "Billable GitHub Actions minutes of the account in GITHUB_OWNER for a month (default: the current month), from the billing usage report. Needs the account-level Plan read permission and the enhanced billing platform; unavailable otherwise.",
    {
      year: z.number().int().min(2020).max(2100).optional().describe("Year, default current"),
      month: z.number().int().min(1).max(12).optional().describe("Month 1-12, default current"),
    },
    async ({ year, month }) => {
      try {
        if (config.owner === null) {
          return errorResult("actions_usage is disabled: GITHUB_OWNER is not set");
        }
        const today = dayOf(now().getTime(), config.timeZone);
        const useYear = year ?? Number(today.slice(0, 4));
        const useMonth = month ?? Number(today.slice(5, 7));
        const result = await fetchActionsUsage(client, config.owner, { year: useYear, month: useMonth });
        return textResult({ owner: config.owner, year: useYear, month: useMonth, minutes: result.minutes, usageLines: result.items });
      } catch (error) {
        return errorResult(errorClass(error, { permission: "plan" }));
      }
    }
  );

  tool(
    "source_health",
    "Source contract v1 health document: token check and expiration, reachability of each configured repository, availability of workflow runs, Dependabot, code scanning and billing.",
    {},
    async () => textResult(await collectSourceHealth({ client, config }, now()))
  );

  tool(
    "source_snapshot",
    "Source contract v1 snapshot: workflow runs, failures, success rate and median duration, default branch commits, merged pull requests, issues opened and closed per month per repository, plus today's open Dependabot and code scanning alerts and account Actions minutes when available.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot({ client, config }, { from, to }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
