import { z } from "zod";
import { failedDeployment, fetchDeployments, fetchProject, publicDeployment } from "./vercel.js";
import { accountPlan, collectCapabilities, collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { collectWebAnalyticsSeries, windowMonthsFor, windowStartDay } from "./analytics.js";
import { summarizeCharges } from "./billing.js";
import { domainProblems, inspectProjectDomains, probeCertificates } from "./domains.js";
import { collectObservabilitySeries } from "./observability.js";
import { describeError, errorResult, InputError, monthWindows, parseRange, textResult, truncatedResult } from "./util.js";

function resolveProject(config, name) {
  const byKey = config.projects.find((item) => item.key === name);
  if (byKey) return byKey;
  const byLabel = config.projects.filter((item) => item.project === name);
  if (byLabel.length === 1) return byLabel[0];
  const configured = config.projects.map((item) => item.key).join(", ");
  if (byLabel.length > 1) {
    throw new InputError(`Project label "${name}" matches several projects, use one of: ${configured}`);
  }
  throw new InputError(`Project "${name}" is not configured. Configured: ${configured}`);
}

export function registerTools(server, { client, config, now = () => new Date() }) {
  const secrets = [config.token];
  const failure = (error) => errorResult(describeError(error, "tool", secrets));

  server.tool(
    "list_projects",
    "Lists the Vercel projects configured in VERCEL_PROJECTS with their id, name, framework and last update. Only configured projects are returned.",
    {},
    async () => {
      const projects = [];
      for (const entry of config.projects) {
        try {
          projects.push({ key: entry.key, project: entry.project, ...(await fetchProject(client, entry.key)) });
        } catch (error) {
          projects.push({ key: entry.key, project: entry.project, error: describeError(error, "project", secrets) });
        }
      }
      return textResult({ projects });
    }
  );

  server.tool(
    "list_deployments",
    "Most recent deployments of a configured project (state, createdAt, target), newest first, paginated up to the limit.",
    {
      project: z.string().describe("Project key from VERCEL_PROJECTS (id or name) or its unique project label"),
      limit: z.number().int().min(1).max(200).default(20).describe("Maximum deployments to return"),
    },
    async ({ project, limit }) => {
      try {
        const entry = resolveProject(config, project);
        const details = await fetchProject(client, entry.key);
        const result = await fetchDeployments(client, details.id ?? entry.key, { limit });
        return truncatedResult({
          key: entry.key,
          project: entry.project,
          projectId: details.id,
          count: result.deployments.length,
          moreAvailable: result.truncated,
          deployments: result.deployments.map(publicDeployment),
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: token check (team or user), reachability of each configured project and its latest deployment.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth({ client, config }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot per configured project: deployments, failed deployments, production deployments, OOM deployments, build duration (avg, p95) and failures by error code per month; Web Analytics (pageviews, visitors, top custom events), billing cost, domain and certificate expiry and Observability daily series when the feature is enabled and the plan allows it (reported in the notes otherwise).",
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

  const requireFeature = (name) => {
    if (!config.features.has(name)) throw new InputError(`Feature ${name} is disabled (VERCEL_FEATURES)`);
  };
  const projectInfo = async (name) => {
    const entry = resolveProject(config, name);
    const project = await fetchProject(client, entry.key);
    return { entry, id: project.id ?? entry.key, name: project.name };
  };
  const rangeOf = (from, to) => {
    const range = parseRange(from, to);
    return { range, windows: monthWindows(range.from, range.to), today: now().toISOString().slice(0, 10) };
  };
  const rangeSchema = {
    from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
    to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
  };

  server.tool(
    "plan_probe",
    "Reports which optional capabilities answer for this token and plan (deployments API version, Web Analytics, billing charges, domains, certificates, Observability and Speed Insights), with the class of error when one is unavailable.",
    {},
    async () => {
      try {
        return textResult(await collectCapabilities({ client, config }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "list_failed_deployments",
    "Failed deployments (state ERROR) of a configured project, newest first, with errorCode, out-of-memory flag, target and build duration. Free-text error messages, creators and git metadata are never returned.",
    {
      project: z.string().describe("Project key from VERCEL_PROJECTS (id or name) or its unique project label"),
      limit: z.number().int().min(1).max(100).default(20).describe("Maximum deployments to return"),
    },
    async ({ project, limit }) => {
      try {
        const entry = resolveProject(config, project);
        const details = await fetchProject(client, entry.key);
        const result = await fetchDeployments(client, details.id ?? entry.key, { limit, state: "ERROR", maxPages: 2 });
        return truncatedResult({
          key: entry.key,
          project: entry.project,
          count: result.deployments.length,
          moreAvailable: result.truncated,
          deployments: result.deployments.map(failedDeployment),
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "web_analytics_summary",
    "Web Analytics series of a configured project from the public query API: page views and visitors per month and per day (UTC, production) plus the top custom event names with counts. Days outside the plan reporting window are unknown.",
    { project: z.string().describe("Project key or label"), ...rangeSchema },
    async ({ project, from, to }) => {
      try {
        requireFeature("web-analytics");
        const info = await projectInfo(project);
        const { range, windows, today } = rangeOf(from, to);
        const plan = config.webAnalyticsWindowMonths === null ? await accountPlan(client, config) : null;
        const window = windowMonthsFor({ override: config.webAnalyticsWindowMonths, plan });
        const notes = [];
        const series = await collectWebAnalyticsSeries({
          client,
          entry: info.entry,
          projectId: info.id,
          range,
          windows,
          today,
          windowStart: windowStartDay(today, window.months),
          notes,
        });
        return truncatedResult({ key: info.entry.key, project: info.entry.project, window, series, notes });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "billing_charges_summary",
    "Billing charges (FOCUS) aggregated per configured project and month in USD, with the top services and SKUs. No row dumps; charges without a project tag are only counted.",
    rangeSchema,
    async ({ from, to }) => {
      try {
        requireFeature("billing");
        const { range, today } = rangeOf(from, to);
        const resolved = [];
        for (const entry of config.projects) resolved.push(await projectInfo(entry.key));
        return truncatedResult(await summarizeCharges({ client, resolved, range, today }));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "domain_health",
    "Domains of a configured project: verified, misconfigured, how they are configured, days to certificate expiry and days to registrar expiry (only for domains bought at Vercel). No owner or creator data.",
    { project: z.string().describe("Project key or label") },
    async ({ project }) => {
      try {
        requireFeature("domains");
        const info = await projectInfo(project);
        const certs = await probeCertificates(client);
        const result = await inspectProjectDomains({ client, projectId: info.id, certs, cache: new Map(), now: now() });
        return textResult({
          key: info.entry.key,
          project: info.entry.project,
          certificates: certs.available ? "available" : `unavailable: ${certs.reason}`,
          total: result.total,
          truncated: result.truncated,
          domains: result.domains.map(({ label, ...domain }) => domain),
          problems: domainProblems(result.domains),
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "observability_summary",
    "Daily series from the Observability query API for a configured project: function invocations, 5xx count, outgoing bandwidth and Speed Insights p75 (LCP, INP, CLS, TTFB). Needs Observability Plus for the platform metrics; reported as unavailable otherwise.",
    { project: z.string().describe("Project key or label"), ...rangeSchema },
    async ({ project, from, to }) => {
      try {
        requireFeature("observability");
        const info = await projectInfo(project);
        const { range, today } = rangeOf(from, to);
        const notes = [];
        const series = await collectObservabilitySeries({ client, config, resolved: [info], range, today, notes, now: now() });
        return truncatedResult({ key: info.entry.key, project: info.entry.project, series, notes });
      } catch (error) {
        return failure(error);
      }
    }
  );
}
