import { createHash } from "node:crypto";
import { isExpiredCredential } from "./client.js";
import {
  availableDailyRange,
  fetchDailyMetric,
  fetchMediaInsights,
  fetchMediaPage,
  fetchProfile,
  MAX_MEDIA_PAGE,
  SNAPSHOT_MEDIA_METRICS,
} from "./instagram.js";
import { TokenExpiredError } from "./token.js";
import {
  addDays,
  dayInZone,
  daysBetween,
  isPartialWindow,
  isPlausibleDay,
  messageOf,
  monthWindows,
  parseRange,
  sha256,
  toEpochSeconds,
  zonedDayEndMs,
  zonedDayStartMs,
} from "./util.js";

export const CONTRACT_VERSION = 1;
export const MAX_SNAPSHOT_MEDIA = 300;
export const RECENT_POST_DAYS = 7;
export const INSIGHTS_LAG_DAYS = 2;
export const MAX_MEDIA_PAGES = 40;

export const FINAL_POST_AGE_MS = 7 * 86400000;
export const MEDIA_CACHE_REFRESH_MS = 7 * 86400000;

const CREDENTIAL_RANK = { valid: 0, unknown: 1, expiring: 2, expired: 3 };

const DAILY_METRICS = [
  { apiMetric: "reach", metric: "reach", unit: "accounts" },
  { apiMetric: "views", metric: "views", unit: "views" },
  { apiMetric: "accounts_engaged", metric: "accounts_engaged", unit: "accounts" },
  { apiMetric: "total_interactions", metric: "total_interactions", unit: "interactions" },
  { apiMetric: "follower_count", metric: "new_followers", unit: "followers" },
];

const MONTHLY_METRICS = [
  { metric: "post_reach", unit: "accounts", field: "reach" },
  { metric: "post_views", unit: "views", field: "views" },
  { metric: "post_interactions", unit: "interactions", field: "total_interactions" },
];

function secretsOf(config) {
  return config.accounts.flatMap((account) => [account.seedToken]);
}

function worst(credentials) {
  let result = { state: "valid", expiresAt: null };
  for (const credential of credentials) {
    if (CREDENTIAL_RANK[credential.state] > CREDENTIAL_RANK[result.state]) {
      result = { state: credential.state, expiresAt: credential.expiresAt };
    } else if (credential.state === result.state && credential.expiresAt && (result.expiresAt === null || credential.expiresAt < result.expiresAt)) {
      result = { ...result, expiresAt: credential.expiresAt };
    }
  }
  return result;
}

async function checkAccount(ctx, account, now, today) {
  const prefix = `account.${account.key}`;
  const facts = {};
  const problems = [];
  const secrets = secretsOf(ctx.config);
  let credential = { state: "unknown", expiresAt: null };
  let latest = null;
  let profile = null;
  try {
    await ctx.tokens.withToken(account, async (token, session) => {
      credential = session.credential;
      facts[`${prefix}.token.expiryKnown`] = session.expiryKnown;
      facts[`${prefix}.token.refreshed`] = session.refreshed;
      facts[`${prefix}.token.refreshDiscarded`] = session.refreshDiscarded;
      facts[`${prefix}.token.datesUnreadable`] = session.datesUnreadable;
      if (session.datesUnreadable) problems.push(`${account.key}/${account.project}: token dates unreadable`);
      if (session.refreshError !== null) {
        facts[`${prefix}.token.refreshError`] = session.refreshError;
        problems.push(`${account.key}/${account.project}: token refresh failed: ${session.refreshError}`);
      }
      profile = await fetchProfile(ctx.client, token);
      facts[`${prefix}.profileFieldsMissing`] = profile.missing.length > 0 ? profile.missing.join(",") : null;
      if (profile.invalid.length > 0) problems.push(`${account.key}/${account.project}: profile fields unrecognized (${profile.invalid.join(", ")})`);
      await ctx.store.recordTotals(account.key, today, profile);
      try {
        const page = await fetchMediaPage(ctx.client, { token, userId: profile.userId, limit: 1 });
        latest = page.items[0]?.timestamp ?? null;
        if (page.invalid > 0) {
          problems.push(`${account.key}/${account.project}: media response had ${page.invalid} unrecognized rows`);
          facts[`${prefix}.mediaOk`] = false;
        }
      } catch (error) {
        if (isExpiredCredential(error)) throw error;
        problems.push(`${account.key}/${account.project}: media query failed: ${messageOf(error, secrets)}`);
        facts[`${prefix}.mediaOk`] = false;
      }
    });
    facts[`${prefix}.reachable`] = true;
    facts[`${prefix}.username`] = profile.username;
    facts[`${prefix}.accountType`] = profile.accountType;
    facts[`${prefix}.followers`] = profile.followers;
    facts[`${prefix}.mediaCount`] = profile.mediaCount;
    facts[`${prefix}.latestMediaAt`] = latest;
  } catch (error) {
    const message = messageOf(error, secrets);
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = message;
    problems.push(`${account.key}/${account.project}: ${message}`);
    if (error instanceof TokenExpiredError) {
      credential = { state: "expired", expiresAt: error.expiresAt ?? credential.expiresAt };
    }
  }
  facts[`${prefix}.credential`] = credential.state;
  facts[`${prefix}.expiresAt`] = credential.expiresAt;
  return { facts, problems, latest, credential, ok: problems.length === 0 };
}

export async function collectSourceHealth(ctx, now = new Date()) {
  const today = dayInZone(now, ctx.config.timezone);
  const details = { accountCount: ctx.config.accounts.length, timezone: ctx.config.timezone, apiVersion: ctx.config.apiVersion };
  const problems = [];
  const credentials = [];
  let allOk = true;
  let latestDataAt = null;
  for (const account of ctx.config.accounts) {
    const result = await checkAccount(ctx, account, now, today);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    credentials.push(result.credential);
    if (!result.ok) allOk = false;
    if (result.latest !== null && (latestDataAt === null || result.latest > latestDataAt)) latestDataAt = result.latest;
  }
  let days = [];
  try {
    for (const account of ctx.config.accounts) days.push(...(await ctx.store.historyDays(account.key)));
    days.sort();
  } catch (error) {
    const message = messageOf(error, secretsOf(ctx.config));
    if (!problems.some((problem) => problem.includes(message))) problems.push(`state: ${message}`);
    allOk = false;
  }
  details.historyDays = days.length;
  return {
    contractVersion: CONTRACT_VERSION,
    ok: allOk,
    checkedAt: now.toISOString(),
    credential: worst(credentials),
    coverage: { from: days[0] ?? null, to: days.length > 0 ? days[days.length - 1] : null },
    latestDataAt,
    details,
    problems,
  };
}

function unknownPoint(from, to) {
  return { from, to, value: null, completeness: "unknown" };
}

function isFreshDay(day, today) {
  return day > addDays(today, -(INSIGHTS_LAG_DAYS + 1));
}

function historyPoints(days, history, field, today) {
  return days.map((day) => {
    const value = history[day]?.[field] ?? null;
    if (value === null) return unknownPoint(day, day);
    return { from: day, to: day, value, completeness: day >= today ? "partial" : "complete" };
  });
}

function insightPoints(days, values, range, today) {
  return days.map((day) => {
    if (values === null || day < range.min || day > range.max || !values.has(day)) return unknownPoint(day, day);
    return { from: day, to: day, value: values.get(day), completeness: isFreshDay(day, today) ? "partial" : "complete" };
  });
}

async function collectDaily(ctx, account, token, userId, range, today, notes, label) {
  const results = new Map();
  const secrets = secretsOf(ctx.config);
  const timeZone = ctx.config.timezone;
  let wroteCache = false;
  for (const item of DAILY_METRICS) {
    const available = availableDailyRange(item.apiMetric, today);
    const from = range.from > available.min ? range.from : available.min;
    const to = range.to < available.max ? range.to : available.max;
    if (range.from < available.min || range.to > available.max) {
      notes.push(`${label}: ${item.metric} is only available from ${available.min} to ${available.max}, other days in the window are reported as unknown`);
    }
    if (to < from) continue;
    const flag = `ts-refused-${item.apiMetric}`;
    const cache = {
      get: (day) => ctx.store.readDailyValue(account.key, item.apiMetric, day),
      set: async (day, value) => {
        wroteCache = true;
        await ctx.store.writeDailyValue(account.key, item.apiMetric, day, value);
      },
      skipTimeSeries: await ctx.store.hasFlag(account.key, flag),
      onTimeSeriesRefused: () => ctx.store.setFlag(account.key, flag),
    };
    try {
      const result = await fetchDailyMetric(ctx.client, { token, userId, metric: item.apiMetric, from, to, timeZone, today }, cache);
      results.set(item.metric, result.days);
      if (result.invalid > 0) notes.push(`${label}: ${result.invalid} ${item.metric} rows unrecognized, the affected days are reported as unknown`);
      if (result.days.size === 0) notes.push(`${label}: ${item.metric} returned no data for ${from}..${to}, reported as unknown`);
    } catch (error) {
      if (isExpiredCredential(error)) throw error;
      notes.push(`${label}: ${item.metric} query failed: ${messageOf(error, secrets)}`);
    }
  }
  if (wroteCache) await ctx.store.pruneDailyCache(account.key);
  return results;
}

function splitFlag(item) {
  return `split-${sha256(`${item.mediaType}/${item.mediaProductType}/${SNAPSHOT_MEDIA_METRICS.join(",")}`).slice(0, 16)}`;
}

async function collectMedia(ctx, account, token, userId, range, notes, label, nowMs) {
  const timeZone = ctx.config.timezone;
  const secrets = secretsOf(ctx.config);
  const posts = [];
  let after = null;
  let truncated = false;
  let invalidRows = 0;
  let emptyWithNext = 0;
  let ordered = true;
  let previousMs = Infinity;
  let oldestDay = "9999-12-31";
  const seenCursors = new Set();
  for (let pages = 1; ; pages++) {
    const page = await fetchMediaPage(ctx.client, {
      token,
      userId,
      limit: MAX_MEDIA_PAGE,
      since: toEpochSeconds(zonedDayStartMs(range.from, timeZone)),
      until: toEpochSeconds(zonedDayEndMs(range.to, timeZone)),
      after,
    });
    invalidRows += page.invalid;
    for (const item of page.items) {
      const itemMs = Date.parse(item.timestamp);
      if (itemMs > previousMs) ordered = false;
      previousMs = itemMs;
      const day = dayInZone(itemMs, timeZone);
      if (day < oldestDay) oldestDay = day;
      if (day >= range.from && day <= range.to && !posts.some((post) => post.id === item.id)) {
        posts.push({ id: item.id, timestamp: item.timestamp, day, insights: null, flag: splitFlag(item) });
      }
    }
    after = page.nextAfter;
    if (page.brokenPaging) {
      truncated = true;
      break;
    }
    if (after === null) break;
    emptyWithNext = page.items.length === 0 ? emptyWithNext + 1 : 0;
    if (emptyWithNext >= 2 || seenCursors.has(after) || posts.length >= MAX_SNAPSHOT_MEDIA || pages >= MAX_MEDIA_PAGES) {
      truncated = true;
      break;
    }
    seenCursors.add(after);
  }
  const cached = await ctx.store.readMediaCache(account.key, posts.map((post) => post.id));
  const fresh = {};
  let withoutInsights = 0;
  let invalidInsights = 0;
  for (const post of posts) {
    const finalized = nowMs - Date.parse(post.timestamp) > FINAL_POST_AGE_MS;
    const hit = cached[post.id];
    const cacheAge = hit ? nowMs - Date.parse(hit.fetchedAt) : NaN;
    if (finalized && cacheAge >= 0 && cacheAge < MEDIA_CACHE_REFRESH_MS) {
      post.insights = hit.values;
      continue;
    }
    try {
      const result = await fetchMediaInsights(ctx.client, {
        token,
        mediaId: post.id,
        metrics: SNAPSHOT_MEDIA_METRICS,
        split: await ctx.store.hasFlag(account.key, post.flag),
      });
      if (result.split) await ctx.store.setFlag(account.key, post.flag);
      post.insights = result.values;
      if (result.invalid.length > 0) invalidInsights += 1;
      else if (finalized) fresh[post.id] = { fetchedAt: new Date(nowMs).toISOString(), publishedAt: post.timestamp, values: result.values };
    } catch (error) {
      if (isExpiredCredential(error)) throw error;
      withoutInsights += 1;
      notes.push(`${label}: insights of one post failed: ${messageOf(error, secrets)}`);
    }
  }
  if (Object.keys(fresh).length > 0) await ctx.store.writeMediaCache(account.key, fresh);
  if (withoutInsights > 0) notes.push(`${label}: ${withoutInsights} posts without insights are left out of the post_* sums`);
  if (invalidInsights > 0) notes.push(`${label}: ${invalidInsights} posts with unrecognized insights are left out of the post_* sums`);
  if (invalidRows > 0) notes.push(`${label}: ${invalidRows} media rows unrecognized, the monthly post series are reported as unknown`);
  if (truncated) notes.push(`${label}: media list truncated at ${posts.length} posts, months not fully covered are reported as unknown`);
  if (truncated && !ordered) notes.push(`${label}: media list was not newest-first, every monthly series is reported as unknown`);
  return { posts, truncated, oldestDay, ordered, unreliable: invalidRows > 0 };
}

function monthlyPoints(windows, media, today, nowMs) {
  return windows.map((window) => {
    const base = { from: window.from, to: window.to };
    if (media === null || media.unreliable || window.from > today) return unknownPoint(window.from, window.to);
    if (media.truncated && (!media.ordered || window.from <= media.oldestDay)) return unknownPoint(window.from, window.to);
    const partialWindow = isPartialWindow(window, today);
    const inMonth = media.posts.filter((post) => post.day >= window.from && post.day <= window.to);
    const recent = inMonth.some((post) => nowMs - Date.parse(post.timestamp) < RECENT_POST_DAYS * 86400000);
    return { ...base, posts: inMonth, partialWindow, recent };
  });
}

function monthlySeriesPoints(prepared, field) {
  return prepared.map((window) => {
    if (window.value !== undefined) return window;
    const { from, to, posts, partialWindow, recent } = window;
    if (field === null) {
      return { from, to, value: posts.length, completeness: partialWindow ? "partial" : "complete" };
    }
    if (posts.length === 0) return { from, to, value: 0, completeness: partialWindow ? "partial" : "complete" };
    const known = posts.filter((post) => post.insights?.[field] !== null && post.insights?.[field] !== undefined);
    if (known.length === 0) return unknownPoint(from, to);
    const value = known.reduce((sum, post) => sum + post.insights[field], 0);
    if (!Number.isSafeInteger(value)) return unknownPoint(from, to);
    const partial = partialWindow || recent || known.length < posts.length;
    return { from, to, value, completeness: partial ? "partial" : "complete" };
  });
}

function finalPoint(point) {
  const valid =
    point.value !== null &&
    point.completeness !== "unknown" &&
    Number.isSafeInteger(point.value) &&
    point.value >= 0 &&
    isPlausibleDay(point.from) &&
    isPlausibleDay(point.to);
  if (valid) return point;
  return unknownPoint(point.from, point.to);
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.dimensions.account}|${series.metric}`;
}

export async function collectSourceSnapshot(ctx, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const timeZone = ctx.config.timezone;
  const today = dayInZone(now, timeZone);
  const windows = monthWindows(range.from, range.to);
  const dayEnd = range.to < today ? range.to : today;
  const days = dayEnd >= range.from ? daysBetween(range.from, dayEnd) : [];
  const series = [];
  const notes = [];
  const secrets = secretsOf(ctx.config);
  for (const account of ctx.config.accounts) {
    const label = `${account.key}/${account.project}`;
    const dimensions = { project: account.project, account: account.key };
    let daily = null;
    let media = null;
    try {
      await ctx.tokens.withToken(account, async (token, session) => {
        if (session.datesUnreadable) notes.push(`${label}: token dates unreadable`);
        const profile = await fetchProfile(ctx.client, token);
        if (profile.missing.length > 0) notes.push(`${label}: profile fields missing (${profile.missing.join(", ")}), reported as unknown`);
        if (profile.invalid.length > 0) notes.push(`${label}: profile fields unrecognized (${profile.invalid.join(", ")}), reported as unknown`);
        await ctx.store.recordTotals(account.key, today, profile);
        if (days.length > 0) daily = await collectDaily(ctx, account, token, profile.userId, { from: range.from, to: dayEnd }, today, notes, label);
        try {
          media = await collectMedia(ctx, account, token, profile.userId, range, notes, label, now.getTime());
        } catch (error) {
          if (isExpiredCredential(error)) throw error;
          notes.push(`${label}: media query failed: ${messageOf(error, secrets)}`);
        }
      });
    } catch (error) {
      notes.push(`${label}: ${messageOf(error, secrets)}`);
    }
    let history = {};
    try {
      history = await ctx.store.readHistory(account.key, days);
    } catch (error) {
      const message = messageOf(error, secrets);
      if (!notes.some((note) => note.includes(message))) notes.push(`${label}: ${message}`);
    }
    const make = (metric, unit, points) => ({ metric, unit, dimensions, points });
    if (days.length > 0) {
      series.push(make("followers", "followers", historyPoints(days, history, "followers", today)));
      series.push(make("media_count", "posts", historyPoints(days, history, "mediaCount", today)));
      for (const item of DAILY_METRICS) {
        const values = daily?.get(item.metric) ?? null;
        series.push(make(item.metric, item.unit, insightPoints(days, values, availableDailyRange(item.apiMetric, today), today)));
      }
    }
    const prepared = monthlyPoints(windows, media, today, now.getTime());
    series.push(make("posts_published", "posts", monthlySeriesPoints(prepared, null)));
    for (const item of MONTHLY_METRICS) {
      series.push(make(item.metric, item.unit, monthlySeriesPoints(prepared, item.field)));
    }
  }
  notes.push("followers and media_count come from the daily history recorded by this MCP at each health or snapshot call: days before the first recording are unknown and today is partial");
  notes.push(`daily insights of the last ${INSIGHTS_LAG_DAYS + 1} days are partial: Meta data can lag up to 48 hours`);
  notes.push("post_reach, post_views and post_interactions are lifetime-to-date totals of the posts published in each month, so they grow after the month closes");
  series.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = { from: new Date(zonedDayStartMs(range.from, timeZone)).toISOString(), to: new Date(zonedDayEndMs(range.to, timeZone)).toISOString() };
  const finalSeries = series.map((item) => ({ ...item, points: item.points.map(finalPoint) }));
  const revision = createHash("sha256").update(JSON.stringify({ period, series: finalSeries })).digest("hex");
  return {
    contractVersion: CONTRACT_VERSION,
    revision,
    period,
    generatedAt: now.toISOString(),
    series: finalSeries,
    rawRef: null,
    notes,
  };
}
