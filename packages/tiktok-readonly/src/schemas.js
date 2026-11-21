import { z } from "zod";
import { TiktokApiError } from "./client.js";
import { MAX_YEAR, MIN_YEAR, parseInstant } from "./util.js";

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

export const TokenResponse = z.object({
  access_token: TokenString,
  expires_in: Lifetime,
  refresh_token: TokenString.optional(),
  refresh_expires_in: Lifetime.optional(),
  scope: ScopeString.optional(),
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

export const TokenRow = z.object({
  accessToken: TokenString.nullish(),
  accessExpiresAt: Instant.nullish(),
  refreshToken: TokenString,
  refreshExpiresAt: Instant.nullish(),
  refreshHash: z.string().regex(/^[0-9a-f]{64}$/).nullish(),
  scope: ScopeString.nullish(),
  obtainedAt: Instant.nullish(),
  source: z.enum(["seed", "refresh", "auth"]).nullish(),
  fromSeq: z.number().int().nonnegative().nullish(),
});

export function countOrNull(value) {
  const result = Count.safeParse(value);
  return result.success ? result.data : null;
}
