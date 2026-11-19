import { addDays, formatDay, isPartialWindow, monthWindows, parseRange } from "./dates.js";
import { LAG_DAYS, fetchSearchRows, lagNote, siteUrlPath } from "./gsc.js";
import { compareStrings, messageOf, sha256 } from "./util.js";

export const CONTRACT_VERSION = 1;
export const MAX_SNAPSHOT_MONTHS = 18;
export const HEALTH_WINDOW_DAYS = 10;

const SNAPSHOT_METRICS = [
  { name: "clicks", unit: "clicks" },
  { name: "impressions", unit: "impressions" },
  { name: "ctr", unit: "ratio" },
  { name: "position", unit: "position" },
];

function failureProblem(ctx, site, step, error) {
  const status = error?.status ?? null;
  const access = `add the service account ${ctx.auth.email} as a user of the property in Search Console (Settings > Users and permissions)`;
  let hint = "";
  if (status === 403) hint = `, ${access}`;
  if (status === 404) {
    hint = `, the site URL must match the Search Console property exactly (URL-prefix ends with /) and ${access}`;
  }
  return `${site.project} (${site.siteUrl}): ${step} failed (${status ?? "no status"})${hint}: ${messageOf(error)}`;
}

async function checkSite(ctx, site, today) {
  const prefix = site.project;
  const facts = { [`${prefix}.siteUrl`]: site.siteUrl };
  const problems = [];
  let permissionLevel = null;
  try {
    const info = await ctx.client.request("GET", siteUrlPath(site.siteUrl));
    permissionLevel = info.permissionLevel ?? null;
    facts[`${prefix}.permissionLevel`] = permissionLevel;
    if (permissionLevel === "siteUnverifiedUser") {
      problems.push(`${site.project} (${site.siteUrl}): the service account is an unverified user, no data is available`);
    }
  } catch (error) {
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = error?.status ?? null;
    facts[`${prefix}.error`] = messageOf(error);
    problems.push(failureProblem(ctx, site, "site lookup", error));
    return { ok: false, facts, problems, latest: null, error };
  }
  try {
    const result = await fetchSearchRows(ctx.client, site.siteUrl, {
      from: formatDay(addDays(today, -HEALTH_WINDOW_DAYS)),
      to: formatDay(today),
      dimensions: ["date"],
      limit: HEALTH_WINDOW_DAYS + 2,
    });
    let latest = null;
    for (const row of result.rows) {
      if ((row.impressions ?? 0) > 0 && (latest === null || row.keys[0] > latest)) latest = row.keys[0];
    }
    facts[`${prefix}.reportOk`] = true;
    facts[`${prefix}.recentDays`] = result.rows.length;
    facts[`${prefix}.latestDataDay`] = latest;
    return { ok: permissionLevel !== "siteUnverifiedUser", facts, problems, latest, error: null };
  } catch (error) {
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = error?.status ?? null;
    facts[`${prefix}.error`] = messageOf(error);
    problems.push(failureProblem(ctx, site, "query", error));
    return { ok: false, facts, problems, latest: null, error };
  }
}

export async function collectSourceHealth(ctx) {
  const now = ctx.now();
  const today = new Date(`${formatDay(now)}T00:00:00Z`);
  const details = { serviceAccount: ctx.auth.email, siteCount: ctx.config.sites.length };
  const problems = [];
  let credentialState = "valid";
  let tokenOk = true;
  try {
    await ctx.auth.getToken();
  } catch (error) {
    tokenOk = false;
    credentialState = error?.code === "invalid_grant" ? "expired" : "unknown";
    problems.push(`token exchange failed: ${messageOf(error)}`);
  }
  details.tokenOk = tokenOk;
  let latestDataAt = null;
  let allOk = tokenOk;
  if (tokenOk) {
    for (const site of ctx.config.sites) {
      const result = await checkSite(ctx, site, today);
      Object.assign(details, result.facts);
      problems.push(...result.problems);
      if (!result.ok) allOk = false;
      if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) {
        latestDataAt = result.latest;
      }
      if (result.error?.status === 401) credentialState = "unknown";
    }
  }
  return {
    contractVersion: CONTRACT_VERSION,
    ok: allOk,
    checkedAt: now.toISOString(),
    credential: { state: credentialState, expiresAt: null },
    coverage: { from: null, to: latestDataAt },
    latestDataAt,
    details,
    problems,
  };
}

function pointsFor(windows, byMonth, metricName, today) {
  return windows.map((window) => {
    const value = byMonth.get(window.key)?.[metricName] ?? null;
    if (value === null) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartialWindow(window, today, LAG_DAYS) ? "partial" : "complete",
    };
  });
}

function seriesFor(project, windows, byMonth, today) {
  return SNAPSHOT_METRICS.map((metric) => ({
    metric: metric.name,
    unit: metric.unit,
    dimensions: { project },
    points: pointsFor(windows, byMonth, metric.name, today),
  }));
}

export async function collectSourceSnapshot(ctx, { from, to }) {
  const now = ctx.now();
  const { fromDate, toDate } = parseRange(from, to);
  const windows = monthWindows(fromDate, toDate);
  if (windows.length > MAX_SNAPSHOT_MONTHS) {
    throw new Error(`Snapshot period spans ${windows.length} months, the maximum is ${MAX_SNAPSHOT_MONTHS}`);
  }
  const today = formatDay(now);
  const fromDay = formatDay(fromDate);
  const toDay = formatDay(toDate);
  const series = [];
  const notes = [];
  const lag = lagNote(toDate, now);
  if (lag) notes.push(lag);
  for (const site of ctx.config.sites) {
    const label = `${site.project} (${site.siteUrl})`;
    const byMonth = new Map();
    let failed = false;
    for (const window of windows) {
      try {
        const result = await fetchSearchRows(ctx.client, site.siteUrl, {
          from: window.from,
          to: window.to,
          dimensions: [],
          limit: 1,
        });
        const row = result.rows[0];
        if (row) {
          byMonth.set(window.key, { clicks: row.clicks, impressions: row.impressions, ctr: row.ctr, position: row.position });
        }
      } catch (error) {
        notes.push(`${label}: query for ${window.key} failed (${error?.status ?? "no status"}): ${messageOf(error)}`);
        failed = true;
        break;
      }
    }
    if (!failed && byMonth.size === 0) {
      notes.push(`${label}: no rows returned for the period`);
    }
    series.push(...seriesFor(site.project, windows, byMonth, today));
  }
  series.sort((a, b) => compareStrings(`${a.dimensions.project}|${a.metric}`, `${b.dimensions.project}|${b.metric}`));
  const period = { from: `${fromDay}T00:00:00.000Z`, to: `${toDay}T23:59:59.000Z` };
  return {
    contractVersion: CONTRACT_VERSION,
    revision: sha256(JSON.stringify({ period, series })),
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
