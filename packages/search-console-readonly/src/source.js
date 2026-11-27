import { collectBrand, collectCountries, collectDevices, collectGroups, collectOpportunities, collectTypes, enrichWindows } from "./analytics.js";
import { settingsOf } from "./config.js";
import { createCallScope, HEALTH_BUDGET_MS, isBudgetError, MAX_CONCURRENCY, SNAPSHOT_BUDGET_MS } from "./deadline.js";
import { addDays, formatDay, isPartialWindow, monthWindows, parseRange, partialThreshold } from "./dates.js";
import { LAG_DAYS, fetchSearchRows, lagNote, siteUrlPath } from "./gsc.js";
import { collectInspection, probeInspection, unknownInspection } from "./inspection.js";
import { isIsoDay, safePermissionLevel } from "./pii.js";
import { collectSitemaps, listSitemaps } from "./sitemaps.js";
import { GoogleAuthError } from "./google-auth.js";
import { BUDGET_CLASS, compareStrings, errorClass, messageOf, sha256, sortedDimensions } from "./util.js";

export const CONTRACT_VERSION = 1;
export const MAX_SNAPSHOT_MONTHS = 18;
export const HEALTH_WINDOW_DAYS = 10;
export const PROBE_WINDOW_DAYS = 10;

const SNAPSHOT_METRICS = [
  { name: "clicks", unit: "clicks" },
  { name: "impressions", unit: "impressions" },
  { name: "ctr", unit: "ratio" },
  { name: "position", unit: "position" },
];

function failureProblem(ctx, site, step, error, resource) {
  const status = error?.status ?? null;
  const access = `add the service account ${ctx.auth.email} as a user of the property in Search Console (Settings > Users and permissions)`;
  let hint = "";
  if (status === 403) hint = `, ${access}`;
  if (status === 404) {
    hint = `, the site URL must match the Search Console property exactly (URL-prefix ends with /) and ${access}`;
  }
  return `${site.project} (${site.siteUrl}): ${step} failed (${status ?? "no status"})${hint}: ${errorClass(error, resource)}`;
}

function budgetNote(label, count) {
  return `${label}: ${BUDGET_CLASS} (${count} not collected)`;
}

function plannedProbes(settings, site) {
  return (settings.features.has("sitemaps") ? 1 : 0) + ((settings.inspectUrls.get(site.siteUrl) ?? []).length > 0 ? 1 : 0);
}

async function probeSitemaps(ctx, site) {
  try {
    return { count: (await listSitemaps(ctx, site)).length };
  } catch (error) {
    return isBudgetError(error) ? { budget: true } : { error: errorClass(error, "sitemaps") };
  }
}

async function probeFeatures(ctx, site, today, facts) {
  const prefix = site.project;
  const settings = settingsOf(ctx.config);
  const urls = settings.inspectUrls.get(site.siteUrl) ?? [];
  const [sitemaps, inspection] = await Promise.all([
    settings.features.has("sitemaps") ? probeSitemaps(ctx, site) : null,
    urls.length > 0 ? probeInspection(ctx, site, urls, formatDay(today)) : null,
  ]);
  let missed = 0;
  if (sitemaps?.budget) {
    facts[`${prefix}.sitemaps`] = `skipped: ${BUDGET_CLASS}`;
    missed += 1;
  } else if (sitemaps?.error) {
    facts[`${prefix}.sitemaps`] = `unavailable: ${sitemaps.error}`;
  } else if (sitemaps) {
    facts[`${prefix}.sitemaps`] = "available";
    facts[`${prefix}.sitemapCount`] = sitemaps.count;
  }
  if (inspection?.timeBudget) {
    facts[`${prefix}.urlInspection`] = `skipped: ${BUDGET_CLASS}`;
    missed += 1;
  } else if (inspection) {
    facts[`${prefix}.urlInspection`] = inspection.available ? "available" : `unavailable: ${inspection.reason}`;
  }
  return missed;
}

function abandonedSite(site, facts, count) {
  facts[`${site.project}.reportOk`] = null;
  facts[`${site.project}.errorStatus`] = null;
  facts[`${site.project}.error`] = BUDGET_CLASS;
  return { ok: false, facts, problems: [budgetNote(`${site.project} (${site.siteUrl})`, count)], latest: null, error: null };
}

async function checkSite(ctx, site, today) {
  const prefix = site.project;
  const settings = settingsOf(ctx.config);
  const facts = {
    [`${prefix}.siteUrl`]: site.siteUrl,
    [`${prefix}.pageGroups`]: settings.pageGroups.get(site.project)?.length ?? 0,
    [`${prefix}.brandRegex`]: settings.brandRegexes.has(site.project),
    [`${prefix}.inspectUrls`]: settings.inspectUrls.get(site.siteUrl)?.length ?? 0,
  };
  const problems = [];
  let permissionLevel = null;
  try {
    const info = await ctx.client.request("GET", siteUrlPath(site.siteUrl));
    permissionLevel = info.permissionLevel === undefined || info.permissionLevel === null ? null : safePermissionLevel(info.permissionLevel);
    facts[`${prefix}.permissionLevel`] = permissionLevel;
    if (permissionLevel === "siteUnverifiedUser") {
      problems.push(`${site.project} (${site.siteUrl}): the service account is an unverified user, no data is available`);
    }
  } catch (error) {
    if (isBudgetError(error)) return abandonedSite(site, facts, 2 + plannedProbes(settings, site));
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = error?.status ?? null;
    facts[`${prefix}.error`] = errorClass(error, "sites");
    problems.push(failureProblem(ctx, site, "site lookup", error, "sites"));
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
      if (isIsoDay(row.keys[0]) && (row.impressions ?? 0) > 0 && (latest === null || row.keys[0] > latest)) latest = row.keys[0];
    }
    facts[`${prefix}.reportOk`] = true;
    facts[`${prefix}.recentDays`] = result.rows.length;
    facts[`${prefix}.latestDataDay`] = latest;
    const missed = await probeFeatures(ctx, site, today, facts);
    if (missed > 0) problems.push(budgetNote(`${site.project} (${site.siteUrl})`, missed));
    return { ok: permissionLevel !== "siteUnverifiedUser" && missed === 0, facts, problems, latest, error: null };
  } catch (error) {
    if (isBudgetError(error)) return abandonedSite(site, facts, 1 + plannedProbes(settings, site));
    facts[`${prefix}.reportOk`] = false;
    facts[`${prefix}.errorStatus`] = error?.status ?? null;
    facts[`${prefix}.error`] = errorClass(error, "searchAnalytics");
    problems.push(failureProblem(ctx, site, "query", error, "searchAnalytics"));
    return { ok: false, facts, problems, latest: null, error };
  }
}

export async function collectSourceHealth(ctx, options = {}) {
  const scope = createCallScope({ budgetMs: options.budgetMs ?? HEALTH_BUDGET_MS, concurrency: options.concurrency ?? MAX_CONCURRENCY });
  try {
    return await scope.run(() => healthWithin(ctx));
  } finally {
    scope.dispose();
  }
}

async function healthWithin(ctx) {
  const now = ctx.now();
  const today = new Date(`${formatDay(now)}T00:00:00Z`);
  const settings = settingsOf(ctx.config);
  const details = {
    serviceAccount: ctx.auth.email,
    siteCount: ctx.config.sites.length,
    features: settings.features.size > 0 ? [...settings.features].sort(compareStrings).join(",") : "none",
    types: settings.types.join(",") || "none",
    minImpressions: settings.minImpressions,
    rawQueriesAllowed: settings.allowRawQueries,
  };
  const problems = [];
  let credentialState = "valid";
  let tokenOk = true;
  try {
    await ctx.auth.getToken();
  } catch (error) {
    tokenOk = false;
    credentialState = error?.code === "invalid_grant" ? "expired" : "unknown";
    const reason = isBudgetError(error) ? BUDGET_CLASS : error instanceof GoogleAuthError ? messageOf(error) : "unexpected error";
    problems.push(`token exchange failed: ${reason}`);
  }
  details.tokenOk = tokenOk;
  let latestDataAt = null;
  let allOk = tokenOk;
  const results = tokenOk ? await Promise.all(ctx.config.sites.map((site) => checkSite(ctx, site, today))) : [];
  for (const result of results) {
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (!result.ok) allOk = false;
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) {
      latestDataAt = result.latest;
    }
    if (result.error?.status === 401) credentialState = "unknown";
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

function pointsFor(windows, byMonth, metricName, today, firstIncomplete) {
  return windows.map((window) => {
    const value = byMonth.get(window.key)?.[metricName] ?? null;
    if (value === null) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value,
      completeness: isPartialWindow(window, today, LAG_DAYS, firstIncomplete) ? "partial" : "complete",
    };
  });
}

function seriesFor(project, windows, byMonth, today, firstIncomplete) {
  return SNAPSHOT_METRICS.map((metric) => ({
    metric: metric.name,
    unit: metric.unit,
    dimensions: { project },
    points: pointsFor(windows, byMonth, metric.name, today, firstIncomplete),
  }));
}

function usesWindowSeries(ctx, site) {
  const settings = settingsOf(ctx.config);
  const windowFeatures = ["devices", "countries", "opportunities"];
  return (
    windowFeatures.some((feature) => settings.features.has(feature)) ||
    settings.types.length > 0 ||
    settings.brandRegexes.has(site.project) ||
    (settings.pageGroups.get(site.project)?.length ?? 0) > 0
  );
}

async function resolveFirstIncomplete(ctx, site, now, toDate, notes, tally) {
  if (!usesWindowSeries(ctx, site)) return null;
  const today = new Date(`${formatDay(now)}T00:00:00Z`);
  if (toDate < addDays(today, -PROBE_WINDOW_DAYS)) return null;
  try {
    const result = await fetchSearchRows(ctx.client, site.siteUrl, {
      from: formatDay(addDays(today, -(PROBE_WINDOW_DAYS - 1))),
      to: formatDay(today),
      dimensions: ["date"],
      limit: PROBE_WINDOW_DAYS + 2,
      dataState: "all",
    });
    return result.firstIncompleteDate;
  } catch (error) {
    if (isBudgetError(error)) {
      tally.missed += 1;
      return null;
    }
    notes.push(
      `${site.project} (${site.siteUrl}): first incomplete date unavailable, ${errorClass(error, "searchAnalytics")}, using the ${LAG_DAYS} day lag rule`
    );
    return null;
  }
}

async function collectEnrichment(ctx, site, { fromDate, toDate, now, firstIncomplete }, tally) {
  const settings = settingsOf(ctx.config);
  const today = formatDay(now);
  const todayDate = new Date(`${today}T00:00:00Z`);
  const partialFrom = partialThreshold(today, LAG_DAYS, firstIncomplete);
  const label = `${site.project} (${site.siteUrl})`;
  const fixed = (notes, extra = []) => Promise.resolve({ series: extra, notes });
  const tasks = [];
  const windows = enrichWindows(fromDate, toDate, now);
  if (windows) {
    const groups = settings.pageGroups.get(site.project) ?? [];
    const brand = settings.brandRegexes.get(site.project);
    if (settings.features.has("devices")) tasks.push(collectDevices(ctx, site, windows, partialFrom, tally));
    if (settings.features.has("countries")) tasks.push(collectCountries(ctx, site, windows, partialFrom, tally));
    if (settings.types.length > 0) tasks.push(collectTypes(ctx, site, windows, partialFrom, settings.types, tally));
    if (brand) tasks.push(collectBrand(ctx, site, windows, partialFrom, brand, tally));
    if (groups.length > 0) tasks.push(collectGroups(ctx, site, windows, partialFrom, groups, tally));
    if (settings.features.has("opportunities")) tasks.push(collectOpportunities(ctx, site, windows, partialFrom, tally));
  } else {
    tasks.push(fixed([`${label}: the period starts in the future, enriched series were skipped`]));
  }
  const urls = settings.inspectUrls.get(site.siteUrl) ?? [];
  const wantsSitemaps = settings.features.has("sitemaps");
  if (fromDate <= todayDate && todayDate <= toDate) {
    if (wantsSitemaps) tasks.push(collectSitemaps(ctx, site, today, tally));
    if (urls.length > 0) tasks.push(collectInspection(ctx, site, urls, today, tally));
  } else if (wantsSitemaps || urls.length > 0) {
    tasks.push(fixed([`${label}: sitemap and url inspection series describe today, the period does not include it so they are unknown`]));
    if (urls.length > 0) tasks.push(Promise.resolve(unknownInspection(site, formatDay(toDate))));
  }
  const series = [];
  const notes = [];
  for (const result of await Promise.all(tasks)) {
    series.push(...result.series);
    notes.push(...result.notes);
  }
  return { series, notes };
}

async function collectSite(ctx, site, { windows, fromDate, toDate, now }) {
  const label = `${site.project} (${site.siteUrl})`;
  const today = formatDay(now);
  const notes = [];
  const tally = { missed: 0 };
  const byMonth = new Map();
  let failed = false;
  const fetchWindow = async (window) => {
    try {
      return { window, result: await fetchSearchRows(ctx.client, site.siteUrl, { from: window.from, to: window.to, dimensions: [], limit: 1 }) };
    } catch (error) {
      return { window, error };
    }
  };
  const first = await fetchWindow(windows[0]);
  const rest = first.error
    ? windows.slice(1).map((window) => ({ window, skipped: true }))
    : await Promise.all(windows.slice(1).map(fetchWindow));
  for (const outcome of [first, ...rest]) {
    if (outcome.skipped) {
      tally.missed += 1;
      continue;
    }
    if (outcome.error) {
      failed = true;
      if (isBudgetError(outcome.error)) {
        tally.missed += 1;
        continue;
      }
      notes.push(`${label}: query for ${outcome.window.key} failed (${outcome.error?.status ?? "no status"}): ${errorClass(outcome.error, "searchAnalytics")}`);
      break;
    }
    const row = outcome.result.rows[0];
    if (row) {
      byMonth.set(outcome.window.key, { clicks: row.clicks, impressions: row.impressions, ctr: row.ctr, position: row.position });
    }
  }
  if (!failed && byMonth.size === 0) {
    notes.push(`${label}: no rows returned for the period`);
  }
  const firstIncomplete = failed ? null : await resolveFirstIncomplete(ctx, site, now, toDate, notes, tally);
  const series = seriesFor(site.project, windows, byMonth, today, firstIncomplete);
  if (!failed) {
    const enriched = await collectEnrichment(ctx, site, { fromDate, toDate, now, firstIncomplete }, tally);
    series.push(...enriched.series);
    notes.push(...enriched.notes);
  }
  if (tally.missed > 0) notes.push(budgetNote(label, tally.missed));
  return { series, notes };
}

export async function collectSourceSnapshot(ctx, { from, to }, options = {}) {
  const now = ctx.now();
  const { fromDate, toDate } = parseRange(from, to);
  const windows = monthWindows(fromDate, toDate);
  if (windows.length > MAX_SNAPSHOT_MONTHS) {
    throw new Error(`Snapshot period spans ${windows.length} months, the maximum is ${MAX_SNAPSHOT_MONTHS}`);
  }
  const fromDay = formatDay(fromDate);
  const toDay = formatDay(toDate);
  const notes = [];
  const lag = lagNote(toDate, now);
  if (lag) notes.push(lag);
  const scope = createCallScope({ budgetMs: options.budgetMs ?? SNAPSHOT_BUDGET_MS, concurrency: options.concurrency ?? MAX_CONCURRENCY });
  let parts;
  try {
    parts = await scope.run(() => Promise.all(ctx.config.sites.map((site) => collectSite(ctx, site, { windows, fromDate, toDate, now }))));
  } finally {
    scope.dispose();
  }
  const series = parts.flatMap((part) => part.series);
  notes.push(...parts.flatMap((part) => part.notes));
  const key = (entry) => `${entry.dimensions.project}|${entry.metric}|${sortedDimensions(entry.dimensions)}`;
  series.sort((a, b) => compareStrings(key(a), key(b)));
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
