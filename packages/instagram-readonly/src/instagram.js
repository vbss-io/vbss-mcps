import { addDays, daysBetween, dayInZone, normalizeDay, parseGraphTime, pathSegment, spanDays, toEpochSeconds, zonedDayEndMs, zonedDayStartMs } from "./util.js";

export const MAX_INSIGHTS_DAYS = 30;
export const FOLLOWER_COUNT_DAYS = 30;
export const INSIGHTS_RETENTION_DAYS = 90;
export const MAX_MEDIA_PAGE = 50;

export const ACCOUNT_METRICS = [
  "reach",
  "views",
  "accounts_engaged",
  "total_interactions",
  "likes",
  "comments",
  "shares",
  "saves",
  "replies",
  "reposts",
  "profile_links_taps",
  "follower_count",
];

export const REMOVED_METRICS = {
  impressions: "deprecated by Meta (all versions since 2025-04-21), use views",
  plays: "deprecated by Meta (2025-04-21), use views",
  video_views: "removed by Meta (2025-01-08), use views",
  profile_views: "removed from account insights by Meta (2025-01-08)",
  website_clicks: "removed from account insights by Meta (2025-01-08)",
  email_contacts: "removed from account insights by Meta (2025-01-08)",
  phone_call_clicks: "removed from account insights by Meta (2025-01-08)",
  text_message_clicks: "removed from account insights by Meta (2025-01-08)",
  get_direction_clicks: "removed from account insights by Meta (2025-01-08)",
};

export const MEDIA_METRICS = ["reach", "views", "saved", "shares", "total_interactions", "likes", "comments", "reposts"];
export const SNAPSHOT_MEDIA_METRICS = ["reach", "views", "total_interactions"];

const PROFILE_FIELDS = "user_id,username,account_type,followers_count,follows_count,media_count";
const MEDIA_FIELDS = "id,media_type,media_product_type,timestamp,permalink,like_count,comments_count";
const MEDIA_FIELDS_BASIC = "id,media_type,timestamp,permalink,like_count,comments_count";

export function isUnsupported(error) {
  return error?.status === 400 && error?.expiredToken !== true && error?.retryable !== true;
}

function count(value) {
  return Number.isFinite(value) ? value : null;
}

export async function fetchProfile(client, token) {
  const result = await client.get("/me", { token, query: { fields: PROFILE_FIELDS } });
  const userId = result?.user_id ?? result?.id;
  if (userId === undefined || userId === null) {
    throw new Error("profile response did not include the account id");
  }
  return {
    userId: String(userId),
    username: typeof result.username === "string" ? result.username : null,
    accountType: typeof result.account_type === "string" ? result.account_type : null,
    followers: count(result.followers_count),
    follows: count(result.follows_count),
    mediaCount: count(result.media_count),
  };
}

export async function refreshToken(client, token) {
  const result = await client.get("/refresh_access_token", {
    token,
    query: { grant_type: "ig_refresh_token" },
    versioned: false,
    retries: 0,
  });
  const next = result?.access_token;
  const expiresIn = Number(result?.expires_in);
  if (typeof next !== "string" || next === "" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("token refresh response was incomplete");
  }
  return { token: next, expiresInMs: expiresIn * 1000 };
}

export function availableDailyRange(metric, today) {
  if (metric === "follower_count") return { min: addDays(today, -FOLLOWER_COUNT_DAYS), max: addDays(today, -1) };
  return { min: addDays(today, -(MAX_INSIGHTS_DAYS - 1)), max: today };
}

export function resolveInsightsWindow({ since, until, metric, today }) {
  const notes = [];
  const range = availableDailyRange(metric, today);
  const retentionMin = addDays(today, -(INSIGHTS_RETENTION_DAYS - 1));
  const requestedTo = until === undefined ? range.max : normalizeDay(until, "until");
  const requestedFrom = since === undefined ? addDays(requestedTo, -6) : normalizeDay(since, "since");
  if (requestedTo < requestedFrom) {
    throw new Error(`Invalid window: until (${requestedTo}) is before since (${requestedFrom})`);
  }
  const span = spanDays(requestedFrom, requestedTo);
  if (span > MAX_INSIGHTS_DAYS) {
    throw new Error(`Window spans ${span} days, the API accepts at most ${MAX_INSIGHTS_DAYS} days per insights query: split it into windows of up to ${MAX_INSIGHTS_DAYS} days`);
  }
  let from = requestedFrom;
  let to = requestedTo;
  const minFrom = metric === "follower_count" ? range.min : retentionMin;
  if (to > range.max) {
    to = range.max;
    notes.push(`until clamped to ${range.max}${metric === "follower_count" ? " (follower_count excludes the current day)" : " (no future data)"}`);
  }
  if (from < minFrom) {
    from = minFrom;
    notes.push(`since clamped to ${minFrom} (${metric === "follower_count" ? `follower_count only covers the last ${FOLLOWER_COUNT_DAYS} days` : `account insights are kept for ${INSIGHTS_RETENTION_DAYS} days`})`);
  }
  if (to < from) {
    throw new Error(`Window ${requestedFrom}..${requestedTo} is outside the available range for ${metric} (${minFrom}..${range.max})`);
  }
  return { from, to, notes };
}

function parseInsightsPayload(payload) {
  const item = Array.isArray(payload?.data) ? payload.data[0] : null;
  if (!item) return { series: [], total: null };
  const series = (Array.isArray(item.values) ? item.values : [])
    .filter((entry) => Number.isFinite(entry?.value))
    .map((entry) => ({ value: entry.value, endTime: entry.end_time ?? null }));
  const total = Number.isFinite(item.total_value?.value) ? item.total_value.value : null;
  return { series, total };
}

export function bucketDay(endTime, timeZone) {
  const endMs = parseGraphTime(endTime);
  if (Number.isNaN(endMs)) return null;
  return dayInZone(endMs - 12 * 3600 * 1000, timeZone);
}

async function timeSeriesDaily(client, { token, userId, metric, from, to, timeZone }, variants) {
  const query = {
    metric,
    period: "day",
    since: toEpochSeconds(zonedDayStartMs(from, timeZone)),
    until: toEpochSeconds(zonedDayEndMs(to, timeZone)),
  };
  let lastError = null;
  for (const extra of variants) {
    try {
      const payload = await client.get(`/${pathSegment(userId)}/insights`, { token, query: { ...query, ...extra } });
      const days = new Map();
      for (const entry of parseInsightsPayload(payload).series) {
        const day = bucketDay(entry.endTime, timeZone);
        if (day !== null && day >= from && day <= to) days.set(day, entry.value);
      }
      return days;
    } catch (error) {
      if (!isUnsupported(error)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

export async function fetchDayTotal(client, { token, userId, metric, day, timeZone }) {
  const payload = await client.get(`/${pathSegment(userId)}/insights`, {
    token,
    query: {
      metric,
      period: "day",
      metric_type: "total_value",
      since: toEpochSeconds(zonedDayStartMs(day, timeZone)),
      until: toEpochSeconds(zonedDayEndMs(day, timeZone)),
    },
  });
  return parseInsightsPayload(payload).total;
}

export async function fetchDailyMetric(client, { token, userId, metric, from, to, timeZone, today }, cache = { get: () => undefined, set: () => {} }) {
  if (metric === "follower_count") {
    return { days: await timeSeriesDaily(client, { token, userId, metric, from, to, timeZone }, [{ metric_type: "time_series" }, {}]), source: "time_series" };
  }
  if (cache.skipTimeSeries !== true) {
    try {
      return { days: await timeSeriesDaily(client, { token, userId, metric, from, to, timeZone }, [{ metric_type: "time_series" }]), source: "time_series" };
    } catch (error) {
      if (!isUnsupported(error)) throw error;
      await cache.onTimeSeriesRefused?.();
    }
  }
  const days = new Map();
  const finalBefore = addDays(today, -2);
  for (const day of daysBetween(from, to)) {
    const cached = await cache.get(day);
    if (cached !== undefined) {
      days.set(day, cached);
      continue;
    }
    const value = await fetchDayTotal(client, { token, userId, metric, day, timeZone });
    if (value === null) continue;
    days.set(day, value);
    if (day < finalBefore) await cache.set(day, value);
  }
  return { days, source: "per_day_total" };
}

export async function fetchMediaPage(client, { token, userId, limit, since, until, after }) {
  const query = { limit, since, until, after };
  let payload;
  try {
    payload = await client.get(`/${pathSegment(userId)}/media`, { token, query: { ...query, fields: MEDIA_FIELDS } });
  } catch (error) {
    if (!isUnsupported(error)) throw error;
    payload = await client.get(`/${pathSegment(userId)}/media`, { token, query: { ...query, fields: MEDIA_FIELDS_BASIC } });
  }
  const items = (Array.isArray(payload?.data) ? payload.data : [])
    .filter((item) => item?.id !== undefined && typeof item.timestamp === "string")
    .map((item) => ({
      id: String(item.id),
      mediaType: item.media_type ?? null,
      mediaProductType: item.media_product_type ?? null,
      timestamp: new Date(parseGraphTime(item.timestamp)).toISOString(),
      permalink: item.permalink ?? null,
      likeCount: count(item.like_count),
      commentsCount: count(item.comments_count),
    }));
  const next = payload?.paging?.next ? payload?.paging?.cursors?.after ?? null : null;
  return { items, nextAfter: next };
}

function mediaValue(payload, metric) {
  const item = (Array.isArray(payload?.data) ? payload.data : []).find((entry) => entry?.name === metric);
  if (!item) return null;
  const value = Array.isArray(item.values) ? item.values[0]?.value : item.total_value?.value;
  return Number.isFinite(value) ? value : null;
}

export async function fetchMediaInsights(client, { token, mediaId, metrics, split = false }) {
  const path = `/${pathSegment(mediaId)}/insights`;
  const values = {};
  let usedSplit = split;
  if (!split) {
    try {
      const payload = await client.get(path, { token, query: { metric: metrics.join(",") } });
      for (const metric of metrics) values[metric] = mediaValue(payload, metric);
    } catch (error) {
      if (!isUnsupported(error)) throw error;
      usedSplit = true;
    }
  }
  if (usedSplit) {
    for (const metric of metrics) {
      try {
        values[metric] = mediaValue(await client.get(path, { token, query: { metric } }), metric);
      } catch (inner) {
        if (!isUnsupported(inner)) throw inner;
        values[metric] = null;
      }
    }
  }
  return {
    values,
    unsupported: metrics.filter((metric) => values[metric] === null),
    split: usedSplit,
  };
}
