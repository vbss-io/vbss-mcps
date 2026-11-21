import { createHash } from "node:crypto";
import { isExpiredCredential, isScopeError } from "./client.js";
import { SafeError, addDays, dayEndMs, dayStartMs, isPartialWindow, localDay, messageOf, monthWindows, parseInstant, parseRange } from "./util.js";

export const CONTRACT_VERSION = 1;

const RECENT_VIDEO_MS = 7 * 86400000;
const REQUIRED_TOTALS = ["follower_count", "likes_count", "video_count"];
const CREDENTIAL_RANK = ["expired", "unknown", "expiring", "valid"];

export const LIFETIME_NOTE = "video_views, video_likes, video_comments and video_shares are lifetime-to-date counters read at generation time, summed over the videos published in each month; they are not the views or likes that happened during that month";
export const HISTORY_NOTE = "followers, likes_total and videos come from the daily history kept in the state directory: one reading per local day (the last one taken that day), days before the first reading are unknown";

const DAILY_METRICS = [
  { metric: "followers", unit: "followers", field: "followers" },
  { metric: "likes_total", unit: "likes", field: "likes" },
  { metric: "videos", unit: "videos", field: "videos" },
];

const MONTHLY_METRICS = [
  { metric: "videos_published", unit: "videos", field: null },
  { metric: "video_views", unit: "views", field: "view_count" },
  { metric: "video_likes", unit: "likes", field: "like_count" },
  { metric: "video_comments", unit: "comments", field: "comment_count" },
  { metric: "video_shares", unit: "shares", field: "share_count" },
];

function isCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPending(error) {
  return error?.code === "refresh_pending";
}

function isCredentialFailure(error) {
  return isExpiredCredential(error) || error?.code === "credential_missing" || error?.code === "credential_expired";
}

async function readTotals(ctx, account, day, session = null) {
  const stats = await ctx.api.fetchUserStats(account.key, session);
  if (REQUIRED_TOTALS.some((field) => stats[field] === null)) {
    throw new SafeError("user info did not return the stats fields: check that the user.info.stats scope was granted");
  }
  const totals = { followers: stats.follower_count, likes: stats.likes_count, videos: stats.video_count };
  await ctx.store.recordTotals(account.key, day, totals);
  return { stats, totals };
}

function daysLeft(expiresAt, nowMs) {
  return Math.max(0, Math.floor((Date.parse(expiresAt) - nowMs) / 86400000));
}

function authHint(account) {
  return `run the auth helper (node src/auth.js ${account.key})`;
}

function hasTotals(row) {
  return row !== undefined && isCount(row.followers) && isCount(row.likes) && isCount(row.videos);
}

async function historyEdges(store, key, today) {
  const days = (await store.historyDays(key)).filter((day) => day <= today);
  const valid = async (day) => hasTotals((await store.readHistory(key, [day]))[day]);
  let first = null;
  for (const day of days) {
    if (await valid(day)) {
      first = day;
      break;
    }
  }
  let last = null;
  for (const day of [...days].reverse()) {
    if (await valid(day)) {
      last = day;
      break;
    }
  }
  return { first, last };
}

async function checkAccount(ctx, account, now, today) {
  const secrets = ctx.config.secrets;
  const prefix = `account.${account.key}`;
  const label = `${account.key}/${account.project}`;
  const facts = {};
  const problems = [];
  const nowMs = now.getTime();
  let assessment;
  try {
    assessment = await ctx.tokens.inspect(account);
  } catch (error) {
    const message = messageOf(error, secrets);
    facts[`${prefix}.credential`] = "unknown";
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = message;
    problems.push(`${label}: state directory problem: ${message}`);
    return { facts, problems, assessment: { state: "unknown", expiresAt: null }, reachable: false };
  }
  facts[`${prefix}.credential`] = assessment.state;
  if (assessment.pendingSeq !== undefined) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = `skipped: token file at seq ${assessment.pendingSeq} is not readable yet`;
    problems.push(`${label}: token file at seq ${assessment.pendingSeq} is not readable yet, try again later`);
    return { facts, problems, assessment, reachable: false };
  }
  if (assessment.damagedSeq !== undefined) {
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = `skipped: token chain damaged at seq ${assessment.damagedSeq}`;
    problems.push(`${label}: token chain damaged at seq ${assessment.damagedSeq}: ${authHint(account)}`);
    return { facts, problems, assessment, reachable: false };
  }
  if (assessment.state === "unknown" || assessment.state === "expired") {
    const wording = assessment.state === "unknown" ? "missing" : "expired";
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = `skipped: credential ${wording}`;
    problems.push(`${label}: credential ${wording}: ${authHint(account)}`);
    return { facts, problems, assessment, reachable: false };
  }
  try {
    const { totals } = await readTotals(ctx, account, today);
    facts[`${prefix}.reachable`] = true;
    facts[`${prefix}.followers`] = totals.followers;
    facts[`${prefix}.likes`] = totals.likes;
    facts[`${prefix}.videos`] = totals.videos;
  } catch (error) {
    const message = messageOf(error, secrets);
    facts[`${prefix}.reachable`] = false;
    facts[`${prefix}.error`] = message;
    if (isCredentialFailure(error)) {
      assessment = { state: "expired", expiresAt: assessment.expiresAt };
      facts[`${prefix}.credential`] = "expired";
      problems.push(`${label}: credential rejected by TikTok: ${authHint(account)}`);
    } else if (isPending(error)) {
      assessment = { state: "unknown", expiresAt: assessment.expiresAt };
      facts[`${prefix}.credential`] = "unknown";
      problems.push(`${label}: ${message}`);
    } else if (isScopeError(error)) {
      problems.push(`${label}: a required scope is not granted: authorize user.info.stats and video.list again with the auth helper`);
    } else {
      problems.push(`${label}: stats query failed: ${message}`);
    }
    return { facts, problems, assessment, reachable: false };
  }
  assessment = await ctx.tokens.inspect(account);
  const event = ctx.tokens.lastEvent(account.key);
  facts[`${prefix}.credential`] = assessment.state;
  facts[`${prefix}.refreshExpiresAt`] = parseInstant(assessment.expiresAt);
  if (event.discarded) facts[`${prefix}.refreshDiscarded`] = true;
  if (event.error) facts[`${prefix}.refreshError`] = event.error;
  if (assessment.state === "expiring") {
    problems.push(`${label}: refresh token expires in ${daysLeft(assessment.expiresAt, nowMs)} days: ${authHint(account)}`);
  }
  return { facts, problems, assessment, reachable: true };
}

function worstCredential(assessments) {
  const state = CREDENTIAL_RANK.find((candidate) => assessments.some((item) => item.state === candidate)) ?? "unknown";
  const expiries = assessments.map((item) => parseInstant(item.expiresAt)).filter(Boolean).sort();
  return { state, expiresAt: expiries.length > 0 ? expiries[0] : null };
}

export async function collectSourceHealth(ctx, now = new Date()) {
  const today = localDay(now, ctx.config.timezone);
  const details = { accountCount: ctx.config.accounts.length, timezone: ctx.config.timezone };
  const problems = [];
  const assessments = [];
  let allOk = true;
  let anyReachable = false;
  for (const account of ctx.config.accounts) {
    const result = await checkAccount(ctx, account, now, today);
    Object.assign(details, result.facts);
    problems.push(...result.problems);
    if (account.seedInvalid === true) problems.push(`seed for ${account.key} has an invalid shape`);
    assessments.push(result.assessment);
    anyReachable = anyReachable || result.reachable;
    if (!result.reachable || !["valid", "expiring"].includes(result.assessment.state)) allOk = false;
  }
  const edges = [];
  for (const account of ctx.config.accounts) {
    try {
      edges.push(await historyEdges(ctx.store, account.key, today));
    } catch {
      allOk = false;
    }
  }
  const firsts = edges.map((edge) => edge.first).filter(Boolean).sort();
  const lasts = edges.map((edge) => edge.last).filter(Boolean).sort();
  const asIso = (day) => (day === undefined ? null : `${day}T00:00:00.000Z`);
  const firstDay = firsts[0];
  const lastDay = lasts[lasts.length - 1];
  let latestDataAt = asIso(lastDay);
  if (anyReachable) latestDataAt = now.toISOString();
  return {
    contractVersion: CONTRACT_VERSION,
    ok: allOk,
    checkedAt: now.toISOString(),
    credential: worstCredential(assessments),
    coverage: { from: asIso(firstDay), to: asIso(lastDay) },
    latestDataAt,
    details,
    problems,
  };
}

function dailySeries(account, history, days, today) {
  const dimensions = { project: account.project, account: account.key };
  return DAILY_METRICS.map((spec) => ({
    metric: spec.metric,
    unit: spec.unit,
    dimensions,
    points: days.map((day) => {
      const raw = history[day]?.[spec.field];
      if (!isCount(raw) || day > today) {
        return { from: day, to: day, value: null, completeness: "unknown" };
      }
      return { from: day, to: day, value: raw, completeness: day === today ? "partial" : "complete" };
    }),
  }));
}

function unknownContentSeries(account, windows) {
  const dimensions = { project: account.project, account: account.key };
  return MONTHLY_METRICS.map((spec) => ({
    metric: spec.metric,
    unit: spec.unit,
    dimensions,
    points: windows.map((window) => ({ from: window.from, to: window.to, value: null, completeness: "unknown" })),
  }));
}

function contentSeries(account, windows, videos, { today, nowMs, truncated, oldestDay, timeZone }) {
  const dimensions = { project: account.project, account: account.key };
  const buckets = new Map();
  const recentMonths = new Set();
  for (const video of videos) {
    const day = localDay(new Date(video.create_time), timeZone);
    const key = day.slice(0, 7);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ ...video, day });
    if (nowMs - Date.parse(video.create_time) < RECENT_VIDEO_MS) recentMonths.add(key);
  }
  return MONTHLY_METRICS.map((spec) => ({
    metric: spec.metric,
    unit: spec.unit,
    dimensions,
    points: windows.map((window) => {
      const base = { from: window.from, to: window.to };
      if (window.from > today) return { ...base, value: null, completeness: "unknown" };
      if (truncated && (oldestDay === null || window.monthStart <= oldestDay)) {
        return { ...base, value: null, completeness: "unknown" };
      }
      const inWindow = (buckets.get(window.key) ?? []).filter((video) => video.day >= window.from && video.day <= window.to);
      const partial =
        isPartialWindow(window, today) || recentMonths.has(window.key);
      const completeness = partial ? "partial" : "complete";
      if (spec.field === null) return { ...base, value: inWindow.length, completeness };
      if (inWindow.some((video) => video[spec.field] === null)) {
        return { ...base, value: null, completeness: "unknown" };
      }
      const total = inWindow.reduce((sum, video) => sum + video[spec.field], 0);
      if (!isCount(total)) return { ...base, value: null, completeness: "unknown" };
      return { ...base, value: total, completeness };
    }),
  }));
}

function seriesKey(series) {
  return `${series.dimensions.project}|${series.dimensions.account}|${series.metric}`;
}

async function accountSeries(ctx, account, range, windows, days, now, today, notes) {
  const label = `${account.key}/${account.project}`;
  const secrets = ctx.config.secrets;
  const timeZone = ctx.config.timezone;
  let skipVideos = false;
  const session = ctx.tokens.openSession(account);
  try {
    await readTotals(ctx, account, today, session);
  } catch (error) {
    skipVideos = isCredentialFailure(error) || isPending(error);
    const message = messageOf(error, secrets);
    const hint = isCredentialFailure(error) && !message.includes("auth helper") ? `, ${authHint(account)}` : "";
    notes.push(`${label}: stats query failed: ${message}${hint}`);
  }
  let history = {};
  try {
    const stored = await ctx.store.historyDays(account.key);
    history = await ctx.store.readHistory(account.key, stored.filter((day) => day >= range.from && day <= range.to));
  } catch (error) {
    notes.push(`${label}: history unavailable: ${messageOf(error, secrets)}`);
  }
  const series = dailySeries(account, history, days, today);
  if (skipVideos) {
    return [...series, ...unknownContentSeries(account, windows)];
  }
  try {
    const result = await ctx.api.fetchVideos(account.key, {
      limit: 20,
      maxPages: 10,
    }, session);
    if (result.skipped > 0) {
      notes.push(`${label}: ${result.skipped} videos with an unrecognized id or creation time, the content series are unknown`);
      return [...series, ...unknownContentSeries(account, windows)];
    }
    const truncated = result.hasMore;
    if (truncated && !result.ordered) {
      notes.push(`${label}: video list truncated after ${result.pages} pages and not in newest-first order, the content series are unknown`);
      return [...series, ...unknownContentSeries(account, windows)];
    }
    const oldest = result.videos.reduce((min, video) => Math.min(min, Date.parse(video.create_time)), Infinity);
    const oldestDay = result.videos.length > 0 ? localDay(new Date(oldest), timeZone) : null;
    if (truncated) {
      notes.push(`${label}: video list truncated after ${result.pages} pages, the month of the oldest video read and older months are unknown`);
    }
    if (result.duplicates > 0) {
      notes.push(`${label}: ${result.duplicates} duplicated videos were ignored`);
    }
    if (result.degraded > 0) {
      notes.push(`${label}: ${result.degraded} videos with unreadable counters, the affected months are unknown`);
    }
    const inRange = result.videos.filter((video) => {
      const day = localDay(new Date(video.create_time), timeZone);
      return day >= range.from && day <= range.to;
    });
    series.push(
      ...contentSeries(account, windows, inRange, { today, nowMs: now.getTime(), truncated, oldestDay, timeZone })
    );
  } catch (error) {
    notes.push(`${label}: video list query failed: ${messageOf(error, secrets)}`);
    series.push(...unknownContentSeries(account, windows));
  }
  return series;
}

export function finalizeSeries(series) {
  return series.map((item) => ({
    ...item,
    points: item.points.map((point) =>
      isCount(point.value) && point.completeness !== "unknown"
        ? point
        : { from: point.from, to: point.to, value: null, completeness: "unknown" }
    ),
  }));
}

export async function collectSourceSnapshot(ctx, { from, to }, now = new Date()) {
  const range = parseRange(from, to);
  const windows = monthWindows(range.from, range.to);
  const today = localDay(now, ctx.config.timezone);
  const days = [];
  for (let day = range.from; day <= range.to; day = addDays(day, 1)) days.push(day);
  const series = [];
  const notes = [];
  for (const account of ctx.config.accounts) {
    series.push(...(await accountSeries(ctx, account, range, windows, days, now, today, notes)));
  }
  const finalSeries = finalizeSeries(series);
  notes.push(`days and months are bucketed in the ${ctx.config.timezone} time zone`);
  notes.push(HISTORY_NOTE);
  notes.push(LIFETIME_NOTE);
  finalSeries.sort((a, b) => {
    const keyA = seriesKey(a);
    const keyB = seriesKey(b);
    if (keyA < keyB) return -1;
    return keyA > keyB ? 1 : 0;
  });
  const period = {
    from: new Date(dayStartMs(range.from, ctx.config.timezone)).toISOString(),
    to: new Date(dayEndMs(range.to, ctx.config.timezone)).toISOString(),
  };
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
