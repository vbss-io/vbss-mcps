import { settingsOf } from "./config.js";
import { addDays, formatDay } from "./dates.js";
import { isBudgetError } from "./deadline.js";
import { fetchBulkRows, LAG_DAYS } from "./gsc.js";
import { isIsoDay, pagePath, safeCountry, safeDevice, stripPageUrl } from "./pii.js";
import { compareStrings, errorClass, median } from "./util.js";

export const WINDOW_DAYS = 28;
export const MOVER_WINDOW_DAYS = 7;
export const TOP_COUNTRIES = 5;
export const POSITION_BUCKETS = ["1-3", "4-10", "11-20", "21+"];

const DAY_MS = 86400000;
const UNIT_BY_METRIC = { clicks: "clicks", impressions: "impressions", ctr: "ratio", position: "position", share: "ratio" };

export function dayDiff(a, b) {
  return Math.round((b.getTime() - a.getTime()) / DAY_MS);
}

export function dayList(start, end) {
  const days = [];
  for (let date = start; date <= end; date = addDays(date, 1)) days.push(formatDay(date));
  return days;
}

export function enrichWindows(fromDate, toDate, now) {
  const today = new Date(`${formatDay(now)}T00:00:00Z`);
  const end = toDate < today ? toDate : today;
  if (fromDate > end) return null;
  const earliest = addDays(end, -(WINDOW_DAYS - 1));
  const start = fromDate > earliest ? fromDate : earliest;
  const length = dayDiff(start, end) + 1;
  const lagEnd = addDays(today, -LAG_DAYS);
  const moverEnd = toDate < lagEnd ? toDate : lagEnd;
  return {
    current: { from: formatDay(start), to: formatDay(end) },
    previous: { from: formatDay(addDays(start, -length)), to: formatDay(addDays(start, -1)) },
    days: dayList(start, end),
    moverCurrent: { from: formatDay(addDays(moverEnd, -(MOVER_WINDOW_DAYS - 1))), to: formatDay(moverEnd) },
    moverPrevious: {
      from: formatDay(addDays(moverEnd, -(2 * MOVER_WINDOW_DAYS - 1))),
      to: formatDay(addDays(moverEnd, -MOVER_WINDOW_DAYS)),
    },
  };
}

function series(metric, unit, dimensions, points) {
  return { metric, unit, dimensions, points };
}

function usable(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function add(acc, key, value) {
  acc[key] = acc[key] === null || !usable(value) ? null : acc[key] + value;
}

function windowPoint(window, value, completeness) {
  if (!usable(value)) return { from: window.from, to: window.to, value: null, completeness: "unknown" };
  return { from: window.from, to: window.to, value, completeness };
}

function dailyPoints(metric, days, byDay, anyRows, partialFrom, truncated) {
  return days.map((day) => {
    const row = byDay.get(day);
    const completeness = day >= partialFrom || truncated ? "partial" : "complete";
    const value = row ? (row[metric] ?? null) : null;
    if (usable(value)) return { from: day, to: day, value, completeness };
    if (row) return { from: day, to: day, value: null, completeness: "unknown" };
    const countable = metric === "clicks" || metric === "impressions";
    if (!row && anyRows && countable && !truncated && day < partialFrom) return { from: day, to: day, value: 0, completeness };
    return { from: day, to: day, value: null, completeness: "unknown" };
  });
}

function dailySeries(project, extraDimensions, metrics, days, byDay, anyRows, partialFrom, truncated) {
  return metrics.map((metric) =>
    series(metric, UNIT_BY_METRIC[metric], { project, ...extraDimensions }, dailyPoints(metric, days, byDay, anyRows, partialFrom, truncated))
  );
}

function foldRows(rows, index, normalize) {
  const merged = new Map();
  for (const row of rows) {
    const key = normalize(row.keys[index]);
    const id = `${row.keys[0]}|${key}`;
    const existing = merged.get(id);
    if (!existing) {
      merged.set(id, { ...row, keys: row.keys.map((value, position) => (position === index ? key : value)) });
      continue;
    }
    existing.clicks = existing.clicks === null || row.clicks === null ? null : existing.clicks + row.clicks;
    existing.impressions = existing.impressions === null || row.impressions === null ? null : existing.impressions + row.impressions;
    existing.ctr = null;
    existing.position = null;
  }
  return [...merged.values()];
}

function groupByDay(rows, dimensionIndex) {
  const groups = new Map();
  for (const row of rows) {
    if (!isIsoDay(row.keys[0])) continue;
    const key = dimensionIndex === null ? "" : row.keys[dimensionIndex];
    const byDay = groups.get(key) ?? new Map();
    byDay.set(row.keys[0], row);
    groups.set(key, byDay);
  }
  return groups;
}

async function guarded(notes, label, resource, work, tally) {
  try {
    return await work();
  } catch (error) {
    if (isBudgetError(error)) {
      tally.missed += 1;
      return null;
    }
    notes.push(`${label}: ${resource} query failed, ${errorClass(error, "searchAnalytics")}`);
    return null;
  }
}

function truncationNote(label, resource, result) {
  return result.truncated ? [`${label}: ${resource} rows hit the cap, values are partial`] : [];
}

function fetchDaily(ctx, site, windows, extra) {
  return fetchBulkRows(ctx.client, site.siteUrl, { from: windows.current.from, to: windows.current.to, dataState: "all", ...extra });
}

export async function collectDevices(ctx, site, windows, partialFrom, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const result = await guarded(notes, label, "device", () => fetchDaily(ctx, site, windows, { dimensions: ["date", "device"] }), tally);
  if (!result) return { series: [], notes };
  notes.push(...truncationNote(label, "device", result));
  const out = [];
  const byDevice = groupByDay(foldRows(result.rows, 1, safeDevice), 1);
  for (const device of [...byDevice.keys()].sort(compareStrings)) {
    out.push(
      ...dailySeries(site.project, { device }, ["clicks", "impressions"], windows.days, byDevice.get(device), true, partialFrom, result.truncated)
    );
  }
  return { series: out, notes };
}

export async function collectCountries(ctx, site, windows, partialFrom, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const result = await guarded(notes, label, "country", () => fetchDaily(ctx, site, windows, { dimensions: ["date", "country"] }), tally);
  if (!result) return { series: [], notes };
  notes.push(...truncationNote(label, "country", result));
  const rows = foldRows(result.rows, 1, safeCountry);
  const totals = new Map();
  for (const row of rows) {
    if (row.keys[1] === "other") continue;
    totals.set(row.keys[1], (totals.get(row.keys[1]) ?? 0) + (row.impressions ?? 0));
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1] || compareStrings(a[0], b[0])).map(([country]) => country);
  const top = ranked.slice(0, TOP_COUNTRIES);
  const byCountry = groupByDay(rows, 1);
  const out = [];
  for (const country of [...top].sort(compareStrings)) {
    out.push(
      ...dailySeries(site.project, { country }, ["clicks", "impressions"], windows.days, byCountry.get(country) ?? new Map(), true, partialFrom, result.truncated)
    );
  }
  if (rows.some((row) => !top.includes(row.keys[1]))) {
    const otherByDay = new Map();
    for (const row of rows) {
      if (top.includes(row.keys[1])) continue;
      const acc = otherByDay.get(row.keys[0]) ?? { clicks: 0, impressions: 0 };
      add(acc, "clicks", row.clicks);
      add(acc, "impressions", row.impressions);
      otherByDay.set(row.keys[0], acc);
    }
    out.push(
      ...dailySeries(site.project, { country: "other" }, ["clicks", "impressions"], windows.days, otherByDay, true, partialFrom, result.truncated)
    );
  }
  return { series: out, notes };
}

export async function collectTypes(ctx, site, windows, partialFrom, types, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const out = [];
  const loaded = await Promise.all(
    types.map(async (type) => {
      const own = [];
      const result = await guarded(own, label, `${type} type`, () => fetchDaily(ctx, site, windows, { dimensions: ["date"], type }), tally);
      if (result) own.push(...truncationNote(label, `${type} type`, result));
      return { type, result, own };
    })
  );
  for (const { type, result, own } of loaded) {
    notes.push(...own);
    if (!result) continue;
    out.push(
      ...dailySeries(
        site.project,
        { searchType: type },
        ["clicks", "impressions", "ctr", "position"],
        windows.days,
        groupByDay(result.rows, null).get("") ?? new Map(),
        result.rows.length > 0,
        partialFrom,
        result.truncated
      )
    );
  }
  return { series: out, notes };
}

function shareSeries(entry) {
  return { ...entry, metric: "unlisted_share", unit: "ratio" };
}

async function dailyMap(ctx, site, windows, filters) {
  const result = await fetchDaily(ctx, site, windows, { dimensions: ["date"], filters });
  return { byDay: groupByDay(result.rows, null).get("") ?? new Map(), truncated: result.truncated, hasRows: result.rows.length > 0 };
}

export async function collectBrand(ctx, site, windows, partialFrom, regex, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const loaded = await guarded(
    notes,
    label,
    "brand",
    async () => {
      const [total, branded, nonBranded] = await Promise.all([
        dailyMap(ctx, site, windows, []),
        dailyMap(ctx, site, windows, [{ dimension: "query", operator: "includingRegex", expression: regex }]),
        dailyMap(ctx, site, windows, [{ dimension: "query", operator: "excludingRegex", expression: regex }]),
      ]);
      return { total, branded, nonBranded };
    },
    tally
  );
  if (!loaded) return { series: [], notes };
  const truncated = loaded.total.truncated || loaded.branded.truncated || loaded.nonBranded.truncated;
  if (truncated) notes.push(`${label}: brand rows hit the cap, values are partial`);
  const unlisted = new Map();
  const share = new Map();
  let negative = false;
  for (const [day, total] of loaded.total.byDay) {
    const branded = loaded.branded.byDay.get(day);
    const nonBranded = loaded.nonBranded.byDay.get(day);
    const entry = {};
    for (const metric of ["clicks", "impressions"]) {
      const parts = [total[metric], branded ? branded[metric] : 0, nonBranded ? nonBranded[metric] : 0];
      const value = parts.every(usable) ? parts[0] - parts[1] - parts[2] : null;
      if (value !== null && value < 0) negative = true;
      entry[metric] = usable(value) && value >= 0 ? value : null;
    }
    unlisted.set(day, entry);
    const totalImpressions = total.impressions;
    share.set(day, { share: entry.impressions !== null && usable(totalImpressions) && totalImpressions > 0 ? entry.impressions / totalImpressions : null });
  }
  if (negative) notes.push(`${label}: branded plus non-branded exceeded the property total on some days, unlisted is unknown there`);
  const out = [];
  const parts = [
    ["branded", loaded.branded.byDay, loaded.branded.hasRows],
    ["nonbranded", loaded.nonBranded.byDay, loaded.nonBranded.hasRows],
    ["unlisted", unlisted, loaded.total.hasRows],
  ];
  for (const [brand, byDay, anyRows] of parts) {
    out.push(...dailySeries(site.project, { brand }, ["clicks", "impressions"], windows.days, byDay, anyRows, partialFrom, truncated));
  }
  out.push(...dailySeries(site.project, {}, ["share"], windows.days, share, false, partialFrom, truncated).map(shareSeries));
  notes.push(`${label}: branded and non-branded use the configured regex and drop anonymized queries, unlisted is the property total minus both`);
  return { series: out, notes };
}

function toEntities(accumulators) {
  const entities = new Map();
  for (const [key, acc] of accumulators) {
    const position = usable(acc.impressions) && acc.impressions > 0 && usable(acc.weighted) ? acc.weighted / acc.impressions : null;
    entities.set(key, { clicks: acc.clicks, impressions: acc.impressions, position: usable(position) ? position : null });
  }
  return entities;
}

function weightedOf(row) {
  if (!usable(row.impressions)) return null;
  if (row.impressions === 0) return 0;
  return usable(row.position) ? row.position * row.impressions : null;
}

function addRow(acc, row) {
  add(acc, "clicks", row.clicks);
  add(acc, "impressions", row.impressions);
  add(acc, "weighted", weightedOf(row));
}

function aggregateRows(rows, keyOf) {
  const accumulators = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!key) continue;
    const acc = accumulators.get(key) ?? { clicks: 0, impressions: 0, weighted: 0 };
    addRow(acc, row);
    accumulators.set(key, acc);
  }
  return { entities: toEntities(accumulators) };
}

export function aggregatePages(rows) {
  return aggregateRows(rows, (row) => stripPageUrl(row.keys[0]));
}

export function aggregateQueries(rows) {
  return aggregateRows(rows, (row) => row.keys[0]);
}

export function assignGroup(url, groups) {
  const path = pagePath(url);
  for (const group of groups) {
    if (group.matches(path)) return group.name;
  }
  return "other";
}

export function summarizeGroups(entities, groups) {
  const names = [...groups.map((group) => group.name), "other"];
  const summary = new Map(names.map((name) => [name, { clicks: 0, impressions: 0, weighted: 0, withImpressions: 0, withClicks: 0 }]));
  for (const [url, entity] of entities) {
    const acc = summary.get(assignGroup(url, groups));
    add(acc, "clicks", entity.clicks);
    add(acc, "impressions", entity.impressions);
    add(acc, "weighted", weightedOf(entity));
    add(acc, "withImpressions", usable(entity.impressions) ? Number(entity.impressions > 0) : null);
    add(acc, "withClicks", usable(entity.clicks) ? Number(entity.clicks > 0) : null);
  }
  return names.map((name) => {
    const acc = summary.get(name);
    const positive = usable(acc.impressions) && acc.impressions > 0;
    return {
      name,
      clicks: acc.clicks,
      impressions: acc.impressions,
      ctr: positive && usable(acc.clicks) ? acc.clicks / acc.impressions : null,
      position: positive && usable(acc.weighted) ? acc.weighted / acc.impressions : null,
      pagesWithImpressions: acc.withImpressions,
      pagesWithClicks: acc.withClicks,
    };
  });
}

const GROUP_METRICS = [
  ["clicks", "clicks", "clicks"],
  ["impressions", "impressions", "impressions"],
  ["ctr", "ratio", "ctr"],
  ["position", "position", "position"],
  ["pages_with_impressions", "pages", "pagesWithImpressions"],
  ["pages_with_clicks", "pages", "pagesWithClicks"],
];

export async function collectGroups(ctx, site, windows, partialFrom, groups, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const names = [...groups.map((group) => group.name), "other"];
  const frames = [
    { window: windows.previous, partial: windows.previous.to >= partialFrom },
    { window: windows.current, partial: windows.current.to >= partialFrom },
  ];
  const loaded = await Promise.all(
    frames.map(async (frame) => {
      const own = [];
      const result = await guarded(
        own,
        label,
        "page group",
        () => fetchBulkRows(ctx.client, site.siteUrl, { from: frame.window.from, to: frame.window.to, dimensions: ["page"] }),
        tally
      );
      if (result) own.push(...truncationNote(label, "page group", result));
      return { frame, result, own };
    })
  );
  const summaries = [];
  for (const { frame, result, own } of loaded) {
    notes.push(...own);
    if (!result) {
      summaries.push(null);
      continue;
    }
    const aggregated = aggregatePages(result.rows);
    summaries.push({
      groups: new Map(summarizeGroups(aggregated.entities, groups).map((entry) => [entry.name, entry])),
      completeness: frame.partial || result.truncated ? "partial" : "complete",
      empty: result.rows.length === 0,
    });
  }
  const out = [];
  for (const name of names) {
    for (const [metric, unit, field] of GROUP_METRICS) {
      const points = frames.map((frame, index) => {
        const summary = summaries[index];
        if (!summary || summary.empty) return windowPoint(frame.window, null, "unknown");
        return windowPoint(frame.window, summary.groups.get(name)[field], summary.completeness);
      });
      out.push(series(metric, unit, { project: site.project, pageGroup: name }, points));
    }
  }
  notes.push(`${label}: page group sums come from the page dimension and differ from property totals, ctr is clicks over impressions and position is impression-weighted (derived)`);
  return { series: out, notes };
}

export function positionBucket(position) {
  const rounded = Math.round(position);
  if (rounded <= 3) return "1-3";
  if (rounded <= 10) return "4-10";
  if (rounded <= 20) return "11-20";
  return "21+";
}

export function summarizeOpportunities(entities, minImpressions) {
  const buckets = new Map([
    ["4-10", []],
    ["11-20", []],
  ]);
  for (const entity of entities.values()) {
    if (!usable(entity.impressions)) return null;
    if (entity.impressions < minImpressions) continue;
    if (!usable(entity.clicks) || !usable(entity.position)) return null;
    const bucket = positionBucket(entity.position);
    if (buckets.has(bucket)) buckets.get(bucket).push({ ...entity, ctr: entity.clicks / entity.impressions });
  }
  let count = 0;
  let impressions = 0;
  let missedClicks = 0;
  for (const list of buckets.values()) {
    const benchmark = median(list.map((entity) => entity.ctr));
    for (const entity of list) {
      if (entity.ctr >= benchmark) continue;
      count += 1;
      impressions += entity.impressions;
      missedClicks += (benchmark - entity.ctr) * entity.impressions;
    }
  }
  return { count, impressions, missedClicks: Math.round(missedClicks * 100) / 100 };
}

export function summarizeMovers(current, previous, { minImpressions, minClicks }) {
  let up = 0;
  let down = 0;
  const keys = new Set([...current.keys(), ...previous.keys()]);
  for (const key of keys) {
    const now = current.get(key) ?? { clicks: 0, impressions: 0 };
    const before = previous.get(key) ?? { clicks: 0, impressions: 0 };
    if (!usable(now.impressions) || !usable(before.impressions)) return null;
    if (Math.max(now.impressions, before.impressions) < minImpressions) continue;
    if (!usable(now.clicks) || !usable(before.clicks)) return null;
    const delta = now.clicks - before.clicks;
    if (delta >= minClicks) up += 1;
    else if (delta <= -minClicks) down += 1;
  }
  return { up, down };
}

export function summarizePositionBuckets(entities) {
  const totals = new Map(POSITION_BUCKETS.map((bucket) => [bucket, 0]));
  for (const entity of entities.values()) {
    if (!usable(entity.impressions)) return null;
    if (entity.impressions === 0) continue;
    if (!usable(entity.position)) return null;
    const bucket = positionBucket(entity.position);
    totals.set(bucket, totals.get(bucket) + entity.impressions);
  }
  return totals;
}

async function loadEntities(ctx, site, notes, label, kind, window, aggregate, tally) {
  const result = await guarded(
    notes,
    label,
    `${kind} opportunity`,
    () => fetchBulkRows(ctx.client, site.siteUrl, { from: window.from, to: window.to, dimensions: [kind] }),
    tally
  );
  if (!result) return null;
  notes.push(...truncationNote(label, `${kind} opportunity`, result));
  return { entities: aggregate(result.rows).entities, partial: result.truncated, empty: result.rows.length === 0 };
}

export async function collectOpportunities(ctx, site, windows, partialFrom, tally = { missed: 0 }) {
  const settings = settingsOf(ctx.config);
  const label = `${site.project} (${site.siteUrl})`;
  const notes = [];
  const current = windows.moverCurrent;
  const dims = { project: site.project };
  const windowPartial = current.to >= partialFrom;
  const jobs = [
    ["query", "current", current, aggregateQueries],
    ["query", "previous", windows.moverPrevious, aggregateQueries],
    ["page", "current", current, aggregatePages],
    ["page", "previous", windows.moverPrevious, aggregatePages],
  ];
  const loadedJobs = await Promise.all(
    jobs.map(async ([kind, which, window, aggregate]) => {
      const own = [];
      const value = await loadEntities(ctx, site, own, label, kind, window, aggregate, tally);
      return { kind, which, value, own };
    })
  );
  const loaded = { query: {}, page: {} };
  for (const job of loadedJobs) {
    notes.push(...job.own);
    loaded[job.kind][job.which] = job.value;
  }
  const completeness = (...frames) => (windowPartial || frames.some((frame) => frame.partial) ? "partial" : "complete");
  const out = [];
  for (const kind of ["query", "page"]) {
    const frame = loaded[kind].current;
    const previous = loaded[kind].previous;
    const entityDims = { ...dims, entity: kind };
    const known = frame !== null && !frame.empty;
    const opportunities = known ? summarizeOpportunities(frame.entities, settings.minImpressions) : null;
    const level = known ? completeness(frame) : "unknown";
    out.push(
      series(`opportunity_${kind === "query" ? "queries" : "pages"}`, "count", dims, [windowPoint(current, opportunities?.count, level)]),
      series("opportunity_impressions", "impressions", entityDims, [windowPoint(current, opportunities?.impressions, level)]),
      series("opportunity_missed_clicks_estimate", "clicks", entityDims, [windowPoint(current, opportunities?.missedClicks, level)])
    );
    const moversKnown = known && previous !== null && !previous.empty;
    const movers = moversKnown
      ? summarizeMovers(frame.entities, previous.entities, { minImpressions: settings.minImpressions, minClicks: settings.moverMinClicks })
      : null;
    const moverLevel = moversKnown ? completeness(frame, previous) : "unknown";
    out.push(
      series("movers_up", "count", entityDims, [windowPoint(current, movers?.up, moverLevel)]),
      series("movers_down", "count", entityDims, [windowPoint(current, movers?.down, moverLevel)])
    );
  }
  const queries = loaded.query.current;
  const queriesKnown = queries !== null && !queries.empty;
  const queryList = queriesKnown ? [...queries.entities.values()] : [];
  const suppressed =
    queriesKnown && queryList.every((entity) => usable(entity.impressions))
      ? queryList.filter((entity) => entity.impressions < settings.minImpressions).length
      : null;
  out.push(series("suppressed_queries", "count", dims, [windowPoint(current, suppressed, queriesKnown ? completeness(queries) : "unknown")]));
  const pages = loaded.page.current;
  const pagesKnown = pages !== null && !pages.empty;
  const buckets = pagesKnown ? summarizePositionBuckets(pages.entities) : null;
  for (const bucket of POSITION_BUCKETS) {
    out.push(
      series("impressions_by_position_bucket", "impressions", { ...dims, positionBucket: bucket }, [
        windowPoint(current, buckets?.get(bucket), pagesKnown ? completeness(pages) : "unknown"),
      ])
    );
  }
  notes.push(`${label}: opportunity and mover series are counts over ${current.from}..${current.to} against the 7 days before, missed clicks are an estimate, position buckets use page-level average positions, query and page text is never stored`);
  return { series: out, notes };
}
