import { z } from "zod";
import { InstagramApiError } from "./client.js";
import { canonicalInstant, parseGraphTime } from "./util.js";

export const INVALID_USERNAME = "(invalid username)";
export const OTHER = "other";

const ID_PATTERN = /^\d{5,25}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._]{1,30}$/;
const PERMALINK_PATTERN = /^https:\/\/www\.instagram\.com\/(p|reel|tv)\/[A-Za-z0-9_-]{5,20}\/$/;
const CURSOR_PATTERN = /^[A-Za-z0-9+/=_.-]{1,1024}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{10,2048}$/;

export const MAX_EXPIRES_IN_SECONDS = 365 * 86400;

export const ACCOUNT_TYPES = ["BUSINESS", "MEDIA_CREATOR"];
export const MEDIA_TYPES = ["IMAGE", "VIDEO", "CAROUSEL_ALBUM"];
export const MEDIA_PRODUCT_TYPES = ["FEED", "REELS", "STORY", "AD"];

const ERROR_CLASSES = [
  /^(bad request|unauthorized|not found|rate limited|network error|unexpected error)$/,
  /^permission denied \((profile|media|insights|media insights|token refresh|request)\)$/,
  /^instagram error [1-5]\d\d$/,
  /^(unrecognized response shape|unexpected response) \((profile|media|insights|media insights|token refresh|request)\)$/,
  /^token refresh response was incomplete$/,
];

export function shapeError(resource) {
  return new InstagramApiError(`unrecognized response shape (${resource})`, { status: 200 });
}

export function parseBody(schema, value, resource) {
  const result = schema.safeParse(value);
  if (!result.success) throw shapeError(resource);
  return result.data;
}

export function knownErrorClass(value) {
  if (typeof value === "string" && ERROR_CLASSES.some((pattern) => pattern.test(value))) return value;
  return "(redacted)";
}

export const Count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const Timestamp = z.string().refine((value) => !Number.isNaN(parseGraphTime(value)));
export const Id = z.string().regex(ID_PATTERN);

const AnyObject = z.object({}).passthrough();

export function countOrNull(value) {
  const result = Count.safeParse(value);
  return result.success ? result.data : null;
}

function enumOrOther(value, allowed) {
  return typeof value === "string" && allowed.includes(value) ? value : OTHER;
}

function present(value) {
  return value !== undefined && value !== null;
}

const ProfileBody = z.object({
  user_id: z.unknown().optional(),
  id: z.unknown().optional(),
  username: z.unknown().optional(),
  account_type: z.unknown().optional(),
  followers_count: z.unknown().optional(),
  follows_count: z.unknown().optional(),
  media_count: z.unknown().optional(),
});

const ProfileId = z.union([Id, z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String).pipe(Id)]);

export function parseProfile(body) {
  const raw = parseBody(ProfileBody, body, "profile");
  const idCandidate = present(raw.user_id) ? raw.user_id : raw.id;
  const id = ProfileId.safeParse(idCandidate);
  if (!id.success) throw shapeError("profile");
  const invalid = [];
  const counted = (field, value) => {
    if (!present(value)) return null;
    const parsed = countOrNull(value);
    if (parsed === null) invalid.push(field);
    return parsed;
  };
  let username = null;
  if (present(raw.username)) username = typeof raw.username === "string" && USERNAME_PATTERN.test(raw.username) ? raw.username : INVALID_USERNAME;
  return {
    userId: id.data,
    username,
    accountType: present(raw.account_type) ? enumOrOther(raw.account_type, ACCOUNT_TYPES) : null,
    followers: counted("followers_count", raw.followers_count),
    follows: counted("follows_count", raw.follows_count),
    mediaCount: counted("media_count", raw.media_count),
    invalid,
  };
}

const RefreshBody = z.object({
  access_token: z.string().regex(TOKEN_PATTERN),
  expires_in: z.number().int().positive().max(MAX_EXPIRES_IN_SECONDS),
});

export function parseRefresh(body) {
  const result = RefreshBody.safeParse(body);
  if (!result.success) throw new InstagramApiError("token refresh response was incomplete", { status: 200 });
  return { token: result.data.access_token, expiresInMs: result.data.expires_in * 1000 };
}

const InsightsBody = z.object({ data: z.array(z.unknown()) });
const InsightsItem = z
  .object({ name: z.string(), values: z.array(z.unknown()).optional(), total_value: z.unknown().optional() })
  .refine((item) => item.values !== undefined || item.total_value !== undefined);
const SeriesEntry = z.object({ value: Count, end_time: Timestamp });
const TotalValue = z.object({ value: Count });

function findItem(payload, metric, resource) {
  const body = parseBody(InsightsBody, payload, resource);
  if (body.data.length === 0) return null;
  const candidate = body.data.find((entry) => AnyObject.safeParse(entry).success && entry.name === metric);
  if (candidate === undefined) throw shapeError(resource);
  return parseBody(InsightsItem, candidate, resource);
}

export function parseInsights(payload, metric) {
  const item = findItem(payload, metric, "insights");
  if (item === null) return { series: [], total: null, invalid: 0 };
  const series = [];
  let invalid = 0;
  for (const entry of item.values === undefined ? [] : item.values) {
    const parsed = SeriesEntry.safeParse(entry);
    if (parsed.success) series.push({ value: parsed.data.value, endTime: parsed.data.end_time });
    else invalid += 1;
  }
  let total = null;
  if (item.total_value !== undefined) {
    const parsed = TotalValue.safeParse(item.total_value);
    if (parsed.success) total = parsed.data.value;
    else invalid += 1;
  }
  return { series, total, invalid };
}

export function parseMediaInsight(payload, metric) {
  const body = parseBody(InsightsBody, payload, "media insights");
  const candidate = body.data.find((entry) => AnyObject.safeParse(entry).success && entry.name === metric);
  if (candidate === undefined) return { value: null, invalid: false };
  const item = InsightsItem.safeParse(candidate);
  if (!item.success) return { value: null, invalid: true };
  const { values, total_value: total } = item.data;
  const source = values !== undefined && values.length > 0 ? values[0] : total;
  if (source === undefined) return { value: null, invalid: false };
  const value = TotalValue.safeParse(source);
  return value.success ? { value: value.data.value, invalid: false } : { value: null, invalid: true };
}

const MediaBody = z.object({ data: z.array(z.unknown()), paging: z.unknown().optional() });
const MediaRow = z.object({
  id: Id,
  timestamp: Timestamp,
  media_type: z.unknown().optional(),
  media_product_type: z.unknown().optional(),
  permalink: z.unknown().optional(),
  like_count: z.unknown().optional(),
  comments_count: z.unknown().optional(),
});
const Paging = z.object({
  next: z.unknown().optional(),
  cursors: z.object({ after: z.unknown().optional() }).passthrough().nullable().optional(),
});

function parseMediaRow(entry) {
  const row = MediaRow.safeParse(entry);
  if (!row.success) return null;
  const item = row.data;
  const permalink = typeof item.permalink === "string" && PERMALINK_PATTERN.test(item.permalink) ? item.permalink : null;
  return {
    id: item.id,
    mediaType: present(item.media_type) ? enumOrOther(item.media_type, MEDIA_TYPES) : null,
    mediaProductType: present(item.media_product_type) ? enumOrOther(item.media_product_type, MEDIA_PRODUCT_TYPES) : null,
    timestamp: canonicalInstant(item.timestamp),
    permalink,
    likeCount: countOrNull(item.like_count),
    commentsCount: countOrNull(item.comments_count),
  };
}

function parseCursor(paging) {
  if (!present(paging)) return { nextAfter: null, brokenPaging: false, hasCursor: false };
  const parsed = Paging.safeParse(paging);
  if (!parsed.success) return { nextAfter: null, brokenPaging: true, hasCursor: false };
  const after = parsed.data.cursors?.after;
  const hasCursor = typeof after === "string" && CURSOR_PATTERN.test(after);
  if (!present(parsed.data.next) || parsed.data.next === "" || parsed.data.next === false) return { nextAfter: null, brokenPaging: false, hasCursor };
  if (hasCursor) return { nextAfter: after, brokenPaging: false, hasCursor };
  return { nextAfter: null, brokenPaging: true, hasCursor };
}

export function parseMediaPage(payload) {
  const body = parseBody(MediaBody, payload, "media");
  const items = [];
  const seen = new Set();
  let invalid = 0;
  for (const entry of body.data) {
    const item = parseMediaRow(entry);
    if (item === null) invalid += 1;
    else if (!seen.has(item.id)) {
      seen.add(item.id);
      items.push(item);
    }
  }
  return { items, invalid, ...parseCursor(body.paging) };
}

const CachedValues = z.object({
  reach: Count.nullable(),
  views: Count.nullable(),
  total_interactions: Count.nullable(),
});

export function parseCachedMedia(row) {
  const parsed = z.object({ fetchedAt: z.string(), values: CachedValues.passthrough() }).passthrough().safeParse(row);
  if (!parsed.success) return null;
  const fetchedAt = canonicalInstant(parsed.data.fetchedAt);
  if (fetchedAt === null) return null;
  const { reach, views, total_interactions: totalInteractions } = parsed.data.values;
  return { fetchedAt, values: { reach, views, total_interactions: totalInteractions } };
}

export function parseHistoryRow(row) {
  const parsed = AnyObject.safeParse(row);
  if (!parsed.success) return null;
  return {
    followers: countOrNull(parsed.data.followers),
    follows: countOrNull(parsed.data.follows),
    mediaCount: countOrNull(parsed.data.mediaCount),
  };
}
