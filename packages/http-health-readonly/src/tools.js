import { z } from "zod";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { errorResult, messageOf, parseRange, textResult, truncatedResult } from "./util.js";

function publicCheck({ check, recorded }) {
  return {
    target: check.target,
    project: check.project,
    at: check.at,
    ok: check.ok === true,
    status: check.status ?? null,
    latencyMs: check.latencyMs ?? null,
    errorClass: check.errorClass ?? null,
    tlsDaysToExpiry: check.tlsDaysToExpiry ?? null,
    recorded,
  };
}

export function registerTools(server, { service, config, now = () => new Date() }) {
  const failure = (error) => errorResult(messageOf(error));

  server.tool(
    "list_targets",
    "Lists the endpoints configured in HEALTH_TARGETS (name, url without query string, project, expected status, optional body regex). Makes no request.",
    {},
    async () => textResult({ targets: service.listTargets() })
  );

  server.tool(
    "check_now",
    "Runs a GET check now against one configured target or all of them (status, latency, ok flag, TLS days to expiry, error class) and records every result in the state directory.",
    { target: z.string().optional().describe("Target name from HEALTH_TARGETS; all targets when omitted") },
    async ({ target }) => {
      try {
        const results = await service.checkNow(target);
        return textResult({ checkedAt: now().toISOString(), results: results.map(publicCheck) });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "history",
    "Stored checks of one target between two local dates (HEALTH_TIMEZONE): daily rollup plus the most recent raw checks, summarised. Makes no request.",
    {
      target: z.string().describe("Target name from HEALTH_TARGETS"),
      from: z.string().describe("Start date (ISO, e.g., 2026-11-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
      limit: z.number().int().min(1).max(500).default(100).describe("Maximum raw checks to return, newest kept"),
    },
    async ({ target, from, to, limit }) => {
      try {
        return truncatedResult(await service.historyOf(target, parseRange(from, to), limit));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: runs one check per target when its last stored check is older than 10 minutes (and records it), reports each target's latest result; the credential state follows the soonest TLS certificate expiry.",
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
    "Source contract v1 snapshot: daily series per target (checks, uptime_pct, latency_p50_ms, latency_p95_ms, failures, tls_days_to_expiry) computed from the stored checks. Takes a fresh sample first: each target whose last stored check is older than 10 minutes is checked (and recorded) in parallel, within the health timeout. Days without checks are unknown, today is partial.",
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
