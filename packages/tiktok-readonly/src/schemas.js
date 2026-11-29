import { z } from "zod";
import { TiktokApiError } from "./client.js";
import { MAX_YEAR, MIN_YEAR, parseInstant, sha256 } from "./util.js";

export const SCOPES = ["user.info.basic", "user.info.stats", "video.list"];
export const RESOURCES = { user: "user info", videos: "video list", token: "oauth token" };
export const MAX_LIFETIME_SECONDS = 10 * 365 * 86400;
export const MAX_VIDEOS_PER_PAGE = 100;
export const MIN_EPOCH_SECONDS = Date.UTC(MIN_YEAR, 0, 1) / 1000;
export const MAX_EPOCH_SECONDS = Date.UTC(MAX_YEAR, 11, 31, 23, 59, 59) / 1000;
export const FUTURE_SLACK_SECONDS = 86400;

export function shapeError(resource) {
  return new TiktokApiError(`unrecognized response shape (${resource})`, { status: 200 });
}

export function parseBody(schema, value, resource) {
  const result = schema.safeParse(value);
  if (!result.success) throw shapeError(resource);
  return result.data;
}

export const Count = z.number().int().safe().nonnegative();
export const Lifetime = z.number().int().positive().max(MAX_LIFETIME_SECONDS);
export const TokenString = z.string().regex(/^[A-Za-z0-9._~*!+/=-]{8,2048}$/);
export const ScopeString = z.string().regex(/^[A-Za-z0-9_.:,-]{1,300}$/);
export const VideoId = z.string().regex(/^\d{5,25}$/);
export const EpochSeconds = z.number().int().min(MIN_EPOCH_SECONDS).max(MAX_EPOCH_SECONDS);
export const Instant = z.string().refine((value) => parseInstant(value) !== null);

export function knownScopesOf(value) {
  if (typeof value !== "string") return [];
  const entries = value.split(/[,\s]+/).filter(Boolean);
  return SCOPES.filter((scope) => entries.includes(scope));
}

export function unrecognizedScopeCount(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== "string") return 1;
  return value.split(/[,\s]+/).filter((entry) => entry !== "" && !SCOPES.includes(entry)).length;
}

export function scopeOf(value) {
  const known = knownScopesOf(value);
  return known.length > 0 ? known.join(",") : null;
}

export const TokenResponse = z.object({
  access_token: TokenString,
  refresh_token: TokenString,
  expires_in: Lifetime,
  scope: z.unknown().optional().transform((value) => scopeOf(value) ?? undefined),
  refresh_expires_in: z.unknown().optional().transform((value) => (value === undefined ? undefined : Lifetime.safeParse(value).success ? value : null)),
});

export const UserInfoResponse = z.object({
  data: z.object({
    user: z.object({
      follower_count: Count.nullish(),
      following_count: Count.nullish(),
      likes_count: Count.nullish(),
      video_count: Count.nullish(),
    }),
  }),
});

export const VideoPageResponse = z.object({
  data: z.object({
    videos: z.array(z.unknown()).max(MAX_VIDEOS_PER_PAGE),
    has_more: z.boolean(),
    cursor: Count.nullish(),
  }),
});

export function tokenRowOf(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const refreshToken = TokenString.safeParse(value.refreshToken);
  if (!refreshToken.success) return null;
  const accessToken = TokenString.safeParse(value.accessToken);
  const hash = typeof value.refreshHash === "string" && /^[0-9a-f]{64}$/.test(value.refreshHash);
  return {
    accessToken: accessToken.success ? accessToken.data : null,
    accessExpiresAt: parseInstant(value.accessExpiresAt),
    refreshToken: refreshToken.data,
    refreshExpiresAt: parseInstant(value.refreshExpiresAt),
    refreshHash: hash ? value.refreshHash : sha256(refreshToken.data),
    scope: scopeOf(value.scope),
  };
}

export function countOrNull(value) {
  const result = Count.safeParse(value);
  return result.success ? result.data : null;
}
