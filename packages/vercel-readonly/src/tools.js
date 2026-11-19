import { z } from "zod";
import { fetchDeployments, fetchProject, publicDeployment } from "./vercel.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { errorResult, messageOf, textResult, truncatedResult } from "./util.js";

function resolveProject(config, name) {
  const byKey = config.projects.find((item) => item.key === name);
  if (byKey) return byKey;
  const byLabel = config.projects.filter((item) => item.project === name);
  if (byLabel.length === 1) return byLabel[0];
  const configured = config.projects.map((item) => item.key).join(", ");
  if (byLabel.length > 1) {
    throw new Error(`Project label "${name}" matches several projects, use one of: ${configured}`);
  }
  throw new Error(`Project "${name}" is not configured. Configured: ${configured}`);
}

export function registerTools(server, { client, config, now = () => new Date() }) {
  const secrets = [config.token];
  const failure = (error) => errorResult(messageOf(error, secrets));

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
          projects.push({ key: entry.key, project: entry.project, error: messageOf(error, secrets) });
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
    "Source contract v1 snapshot: deployments and failed deployments (state ERROR) per month per configured project. Web Analytics is not available through the documented REST API and is reported in the notes.",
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
