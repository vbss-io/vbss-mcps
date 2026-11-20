import { TiktokApiError } from "./client.js";

export const USER_FIELDS = ["follower_count", "following_count", "likes_count", "video_count"];
export const VIDEO_FIELDS = ["id", "create_time", "duration", "view_count", "like_count", "comment_count", "share_count"];
export const MAX_PAGE_SIZE = 20;
export const MAX_PAGES = 10;
export const REFRESH_MARGIN_MS = 10 * 60 * 1000;
export const EXPIRING_DAYS = 30;
export const SCOPES = ["user.info.basic", "user.info.stats", "video.list"];

const DEFAULT_ACCESS_SECONDS = 7200;
const TOKEN_PATH = "/v2/oauth/token/";

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoAfter(nowMs, seconds) {
  return new Date(nowMs + seconds * 1000).toISOString();
}

function validIso(value) {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

export function assessCredential(entry, seed, nowMs) {
  const refreshToken = entry?.refreshToken ?? seed ?? null;
  if (!refreshToken) return { state: "unknown", expiresAt: null };
  const expiresAt = validIso(entry?.refreshExpiresAt);
  if (expiresAt === null) return { state: "valid", expiresAt: null };
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (remainingMs <= 0) return { state: "expired", expiresAt };
  if (remainingMs < EXPIRING_DAYS * 86400000) return { state: "expiring", expiresAt };
  return { state: "valid", expiresAt };
}

export function tokenRecord(response, nowMs, previous = {}) {
  const accessToken = typeof response?.access_token === "string" ? response.access_token : "";
  if (accessToken === "") {
    throw new TiktokApiError("token response did not contain an access token");
  }
  const accessSeconds = finiteOrNull(response.expires_in) ?? DEFAULT_ACCESS_SECONDS;
  const refreshSeconds = finiteOrNull(response.refresh_expires_in);
  const returnedRefresh = typeof response.refresh_token === "string" && response.refresh_token !== "" ? response.refresh_token : null;
  return {
    accessToken,
    accessExpiresAt: isoAfter(nowMs, accessSeconds),
    refreshToken: returnedRefresh ?? previous.refreshToken ?? null,
    refreshExpiresAt: refreshSeconds === null ? (previous.refreshExpiresAt ?? null) : isoAfter(nowMs, refreshSeconds),
    scope: typeof response.scope === "string" ? response.scope : (previous.scope ?? null),
  };
}

export function exchangeAuthorizationCode(client, config, { code, codeVerifier = null }) {
  const form = {
    client_key: config.clientKey,
    client_secret: config.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
  };
  if (codeVerifier !== null) form.code_verifier = codeVerifier;
  return client.request("POST", TOKEN_PATH, { form, secrets: [code, codeVerifier].filter(Boolean), retryServerErrors: false });
}

export function refreshAccessToken(client, config, refreshToken) {
  const form = {
    client_key: config.clientKey,
    client_secret: config.clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  };
  return client.request("POST", TOKEN_PATH, { form, secrets: [refreshToken], retryServerErrors: false });
}

function normalizeVideo(raw) {
  const id = typeof raw?.id === "string" || typeof raw?.id === "number" ? String(raw.id) : "";
  const created = finiteOrNull(raw?.create_time);
  if (id === "" || created === null || created <= 0) return null;
  return {
    id,
    create_time: new Date(created * 1000).toISOString(),
    duration: finiteOrNull(raw.duration),
    view_count: finiteOrNull(raw.view_count),
    like_count: finiteOrNull(raw.like_count),
    comment_count: finiteOrNull(raw.comment_count),
    share_count: finiteOrNull(raw.share_count),
  };
}

export function createTiktokApi({ config, store, client, now = () => new Date() }) {
  function accountOf(key) {
    const account = config.accounts.find((item) => item.key === key);
    if (!account) throw new Error(`Account "${key}" is not configured`);
    return account;
  }

  function ensureAccessToken(key, { rejected = null } = {}) {
    const account = accountOf(key);
    const usable = (entry) =>
      Boolean(entry?.accessToken) &&
      entry.accessToken !== rejected &&
      Date.parse(entry.accessExpiresAt ?? "") - now().getTime() > REFRESH_MARGIN_MS;
    return store.getAccount(key).then((cached) => {
      if (usable(cached)) return cached.accessToken;
      return store.mutate(async (state) => {
        const entry = state.accounts[key] ?? {};
        if (usable(entry)) return { changed: false, value: entry.accessToken };
        const refreshToken = entry.refreshToken ?? account.seedRefreshToken;
        if (!refreshToken) {
          throw new TiktokApiError(`no credential for account ${key}: run the auth helper (node src/auth.js ${key})`, { code: "credential_missing" });
        }
        const response = await refreshAccessToken(client, config, refreshToken);
        const record = tokenRecord(response, now().getTime(), { ...entry, refreshToken });
        state.accounts[key] = { ...entry, ...record };
        return { changed: true, value: record.accessToken };
      });
    });
  }

  async function authed(key, call) {
    const token = await ensureAccessToken(key);
    try {
      return await call(token);
    } catch (error) {
      if (error?.code !== "access_token_invalid") throw error;
      return call(await ensureAccessToken(key, { rejected: token }));
    }
  }

  function fetchUserStats(key) {
    return authed(key, async (token) => {
      const payload = await client.request("GET", "/v2/user/info/", {
        query: { fields: USER_FIELDS.join(",") },
        headers: { Authorization: `Bearer ${token}` },
        secrets: [token],
      });
      const user = payload?.data?.user ?? {};
      return Object.fromEntries(USER_FIELDS.map((field) => [field, finiteOrNull(user[field])]));
    });
  }

  async function fetchVideos(key, { limit = MAX_PAGE_SIZE, cursor = null, maxPages = 1, stopBeforeMs = null } = {}) {
    const pageSize = Math.min(Math.max(1, limit), MAX_PAGE_SIZE);
    const pageLimit = Math.min(Math.max(1, maxPages), MAX_PAGES);
    const videos = [];
    let next = cursor;
    let nextCursor = null;
    let hasMore = false;
    let pages = 0;
    let skipped = 0;
    let boundReached = false;
    while (pages < pageLimit) {
      const body = { max_count: pageSize };
      if (next !== null) body.cursor = next;
      const payload = await authed(key, (token) =>
        client.request("POST", "/v2/video/list/", {
          query: { fields: VIDEO_FIELDS.join(",") },
          headers: { Authorization: `Bearer ${token}` },
          json: body,
          secrets: [token],
        })
      );
      pages += 1;
      const raw = Array.isArray(payload?.data?.videos) ? payload.data.videos : [];
      const page = [];
      for (const item of raw) {
        const video = normalizeVideo(item);
        if (video === null) skipped += 1;
        else page.push(video);
      }
      videos.push(...page);
      hasMore = payload?.data?.has_more === true;
      if (!hasMore) {
        nextCursor = null;
        break;
      }
      const returned = finiteOrNull(payload.data.cursor);
      if (returned === null || returned === next) {
        nextCursor = null;
        break;
      }
      next = returned;
      nextCursor = returned;
      const oldest = page.reduce((min, video) => Math.min(min, Date.parse(video.create_time)), Infinity);
      if (stopBeforeMs !== null && oldest < stopBeforeMs) {
        boundReached = true;
        break;
      }
    }
    return { videos, nextCursor, hasMore, pages, skipped, boundReached };
  }

  return { ensureAccessToken, fetchUserStats, fetchVideos, accountOf };
}
