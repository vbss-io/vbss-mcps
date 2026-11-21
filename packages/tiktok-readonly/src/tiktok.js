import { Lifetime, RESOURCES, SCOPES, TokenResponse, TokenString, scopeOf, shapeError, unrecognizedScopeCount, UserInfoResponse, VideoPageResponse, EpochSeconds, FUTURE_SLACK_SECONDS, VideoId, countOrNull, parseBody } from "./schemas.js";
import { SafeError } from "./util.js";

export const USER_FIELDS = ["follower_count", "following_count", "likes_count", "video_count"];
export const VIDEO_FIELDS = ["id", "create_time", "duration", "view_count", "like_count", "comment_count", "share_count"];
export const MAX_PAGE_SIZE = 20;
export const MAX_PAGES = 10;
export { SCOPES };

const TOKEN_PATH = "/v2/oauth/token/";
const COUNT_FIELDS = ["view_count", "like_count", "comment_count", "share_count"];

function isoAfter(nowMs, seconds) {
  return new Date(nowMs + seconds * 1000).toISOString();
}

export function tokenRecord(response, nowMs, previous = {}) {
  const parsed = parseBody(TokenResponse, response, RESOURCES.token);
  return {
    accessToken: parsed.access_token,
    accessExpiresAt: isoAfter(nowMs, parsed.expires_in),
    refreshToken: parsed.refresh_token,
    refreshExpiresAt:
      parsed.refresh_expires_in === undefined
        ? (previous.refreshExpiresAt ?? null)
        : parsed.refresh_expires_in === null
          ? null
          : isoAfter(nowMs, parsed.refresh_expires_in),
    scope: parsed.scope ?? previous.scope ?? null,
  };
}

export function refreshRecord(response, nowMs, previous) {
  if (TokenResponse.safeParse(response).success) return { record: tokenRecord(response, nowMs, previous), degraded: false };
  const refreshToken = TokenString.safeParse(response?.refresh_token);
  if (!refreshToken.success) throw shapeError(RESOURCES.token);
  const lifetime = Lifetime.safeParse(response.refresh_expires_in);
  return {
    degraded: true,
    record: {
      accessToken: null,
      accessExpiresAt: null,
      refreshToken: refreshToken.data,
      refreshExpiresAt: response.refresh_expires_in === undefined ? (previous.refreshExpiresAt ?? null) : lifetime.success ? isoAfter(nowMs, lifetime.data) : null,
      scope: scopeOf(response.scope) ?? previous.scope ?? null,
    },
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
  return client.request("POST", TOKEN_PATH, { form, retry: false }).then((payload) => ({
    ...parseBody(TokenResponse, payload, RESOURCES.token),
    scope_unrecognized: unrecognizedScopeCount(payload.scope),
  }));
}

export function refreshAccessToken(client, config, refreshToken) {
  const form = {
    client_key: config.clientKey,
    client_secret: config.clientSecret,
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  };
  return client.request("POST", TOKEN_PATH, { form, retry: false });
}

function normalizeVideo(raw, maxEpoch) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = VideoId.safeParse(raw.id);
  const created = EpochSeconds.max(maxEpoch).safeParse(raw.create_time);
  if (!id.success || !created.success) return null;
  return {
    id: id.data,
    create_time: new Date(created.data * 1000).toISOString(),
    duration: countOrNull(raw.duration),
    view_count: countOrNull(raw.view_count),
    like_count: countOrNull(raw.like_count),
    comment_count: countOrNull(raw.comment_count),
    share_count: countOrNull(raw.share_count),
  };
}

export function createTiktokApi({ config, tokens, client, now = () => new Date() }) {
  function accountOf(key) {
    const account = config.accounts.find((item) => item.key === key);
    if (!account) throw new SafeError(`Account "${key}" is not configured`);
    return account;
  }

  function runner(key, session) {
    const account = accountOf(key);
    return session ? session.run : (call) => tokens.withToken(account, call);
  }

  function fetchUserStats(key, session = null) {
    return runner(key, session)(async (token) => {
      const payload = await client.request("GET", "/v2/user/info/", {
        query: { fields: USER_FIELDS.join(",") },
        headers: { Authorization: `Bearer ${token}` },
      });
      const user = parseBody(UserInfoResponse, payload, RESOURCES.user).data.user;
      return Object.fromEntries(USER_FIELDS.map((field) => [field, user[field] ?? null]));
    });
  }

  async function fetchVideos(key, { limit = MAX_PAGE_SIZE, cursor = null, maxPages = 1 } = {}, session = null) {
    const run = runner(key, session);
    const pageSize = Math.min(Math.max(1, limit), MAX_PAGE_SIZE);
    const pageLimit = Math.min(Math.max(1, maxPages), MAX_PAGES);
    const maxEpoch = Math.floor(now().getTime() / 1000) + FUTURE_SLACK_SECONDS;
    const videos = [];
    let next = cursor;
    let nextCursor = null;
    let hasMore = false;
    let pages = 0;
    let skipped = 0;
    let degraded = 0;
    let duplicates = 0;
    const seen = new Set();
    let ordered = true;
    let previousOldest = Infinity;
    while (pages < pageLimit) {
      const body = { max_count: pageSize };
      if (next !== null) body.cursor = next;
      const payload = await run((token) =>
        client.request("POST", "/v2/video/list/", {
          query: { fields: VIDEO_FIELDS.join(",") },
          headers: { Authorization: `Bearer ${token}` },
          json: body,
        })
      );
      pages += 1;
      const data = parseBody(VideoPageResponse, payload, RESOURCES.videos).data;
      const page = [];
      for (const item of data.videos) {
        const video = normalizeVideo(item, maxEpoch);
        if (video === null) skipped += 1;
        else if (seen.has(video.id)) duplicates += 1;
        else {
          seen.add(video.id);
          page.push(video);
        }
      }
      degraded += page.filter((video) => COUNT_FIELDS.some((field) => video[field] === null)).length;
      videos.push(...page);
      for (const video of page) {
        const created = Date.parse(video.create_time);
        if (created > previousOldest) ordered = false;
        previousOldest = Math.min(previousOldest, created);
      }
      hasMore = data.has_more;
      if (!hasMore) {
        nextCursor = null;
        break;
      }
      const returned = data.cursor ?? null;
      if (returned === null || returned === next) {
        nextCursor = null;
        break;
      }
      next = returned;
      nextCursor = returned;
    }
    return { videos, nextCursor, hasMore, pages, skipped, degraded, duplicates, ordered };
  }

  return { fetchUserStats, fetchVideos, accountOf };
}
