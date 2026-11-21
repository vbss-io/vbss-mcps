import { z } from "zod";
import {
  ACCOUNT_METRICS,
  fetchDailyMetric,
  fetchMediaInsights,
  fetchMediaPage,
  fetchProfile,
  MAX_MEDIA_PAGE,
  MEDIA_METRICS,
  REMOVED_METRICS,
  resolveInsightsWindow,
} from "./instagram.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { dayInZone, errorResult, messageOf, normalizeDay, OwnError, sha256, textResult, toEpochSeconds, truncatedResult, zonedDayStartMs } from "./util.js";

const DEFAULT_MEDIA_METRICS = ["reach", "views", "saved", "shares", "total_interactions"];

function resolveAccount(config, name) {
  const byKey = config.accounts.find((item) => item.key === name);
  if (byKey) return byKey;
  const byLabel = config.accounts.filter((item) => item.project === name);
  if (byLabel.length === 1) return byLabel[0];
  const configured = config.accounts.map((item) => item.key).join(", ");
  if (byLabel.length > 1) {
    throw new OwnError(`Project label "${String(name).slice(0, 40)}" matches several accounts, use one of: ${configured}`);
  }
  throw new OwnError(`Account "${String(name).slice(0, 40)}" is not configured. Configured: ${configured}`);
}

function validateMetrics(metrics, allowed, removed = {}) {
  for (const metric of metrics) {
    if (metric in removed) throw new OwnError(`Metric "${String(metric).slice(0, 40)}" is not available: ${removed[metric]}`);
    if (!allowed.includes(metric)) throw new OwnError(`Unknown metric "${String(metric).slice(0, 40)}". Valid: ${allowed.join(", ")}`);
  }
  return [...new Set(metrics)];
}

export function registerTools(server, { ctx, now = () => new Date() }) {
  const { config } = ctx;
  const secrets = config.accounts.map((account) => account.seedToken);
  const failure = (error) => errorResult(messageOf(error, secrets));

  server.tool(
    "list_accounts",
    "Lists the Instagram accounts configured in INSTAGRAM_ACCOUNTS with username, account type and current totals (followers, follows, media). Only configured accounts are returned.",
    {},
    async () => {
      const accounts = [];
      for (const entry of config.accounts) {
        try {
          const profile = await ctx.tokens.withToken(entry, (token) => fetchProfile(ctx.client, token));
          accounts.push({
            key: entry.key,
            project: entry.project,
            username: profile.username,
            account_type: profile.accountType,
            followers_count: profile.followers,
            follows_count: profile.follows,
            media_count: profile.mediaCount,
          });
        } catch (error) {
          accounts.push({ key: entry.key, project: entry.project, error: messageOf(error, secrets) });
        }
      }
      return textResult({ accounts });
    }
  );

  server.tool(
    "account_insights",
    "Daily account insights of a configured account. Metrics: reach, views, accounts_engaged, total_interactions, likes, comments, shares, saves, replies, reposts, profile_links_taps, follower_count (new followers per day, last 30 days, excludes today). Windows are limited to 30 days per query and the last 90 days; windows beyond the limits are refused or clamped with a note. impressions, plays, profile_views and website_clicks no longer exist in the API.",
    {
      account: z.string().describe("Account key from INSTAGRAM_ACCOUNTS or its unique project label"),
      metrics: z.array(z.string()).min(1).max(6).describe("Metrics to read"),
      since: z.string().optional().describe("First day (ISO, e.g., 2026-11-01), default 6 days before until"),
      until: z.string().optional().describe("Last day (ISO), default today (yesterday for follower_count)"),
    },
    async ({ account, metrics, since, until }) => {
      try {
        const entry = resolveAccount(config, account);
        const wanted = validateMetrics(metrics, ACCOUNT_METRICS, REMOVED_METRICS);
        const today = dayInZone(now(), config.timezone);
        const windows = wanted.map((metric) => ({ metric, ...resolveInsightsWindow({ since, until, metric, today }) }));
        const output = await ctx.tokens.withToken(entry, async (token) => {
          const profile = await fetchProfile(ctx.client, token);
          const results = [];
          for (const window of windows) {
            try {
              const result = await fetchDailyMetric(
                ctx.client,
                { token, userId: profile.userId, metric: window.metric, from: window.from, to: window.to, timeZone: config.timezone, today }
              );
              const points = [...result.days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, value]) => ({ day, value }));
              results.push({ metric: window.metric, since: window.from, until: window.to, source: result.source, points, invalid_rows: result.invalid, notes: window.notes });
            } catch (error) {
              if (error?.expiredToken === true) throw error;
              results.push({ metric: window.metric, since: window.from, until: window.to, error: messageOf(error, secrets), notes: window.notes });
            }
          }
          return results;
        });
        return truncatedResult({ account: entry.key, project: entry.project, timezone: config.timezone, metrics: output });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "list_media",
    "Most recent media of a configured account (id, type, product type, timestamp, permalink, like and comment counts) with lifetime insights per media. A metric the media type does not support comes back null and is listed in unsupported_insights instead of failing the call. Captions and comment texts are never returned.",
    {
      account: z.string().describe("Account key from INSTAGRAM_ACCOUNTS or its unique project label"),
      limit: z.number().int().min(1).max(MAX_MEDIA_PAGE).default(10).describe("Maximum media to return"),
      since: z.string().optional().describe("Only media published on or after this day (ISO)"),
      metrics: z.array(z.string()).max(8).optional().describe(`Insights per media, default ${DEFAULT_MEDIA_METRICS.join(", ")}; empty array skips insights`),
    },
    async ({ account, limit, since, metrics }) => {
      try {
        const entry = resolveAccount(config, account);
        const wanted = validateMetrics(metrics ?? DEFAULT_MEDIA_METRICS, MEDIA_METRICS, REMOVED_METRICS);
        const sinceEpoch = since === undefined ? undefined : toEpochSeconds(zonedDayStartMs(normalizeDay(since, "since"), config.timezone));
        const media = await ctx.tokens.withToken(entry, async (token) => {
          const profile = await fetchProfile(ctx.client, token);
          const page = await fetchMediaPage(ctx.client, { token, userId: profile.userId, limit, since: sinceEpoch });
          const items = [];
          for (const item of page.items) {
            const row = {
              id: item.id,
              media_type: item.mediaType,
              media_product_type: item.mediaProductType,
              timestamp: item.timestamp,
              permalink: item.permalink,
              like_count: item.likeCount,
              comments_count: item.commentsCount,
            };
            if (wanted.length > 0) {
              try {
                const flag = `split-${sha256(`${item.mediaType}/${item.mediaProductType}/${wanted.join(",")}`).slice(0, 16)}`;
                const result = await fetchMediaInsights(ctx.client, { token, mediaId: item.id, metrics: wanted, split: await ctx.store.hasFlag(entry.key, flag) });
                if (result.split) await ctx.store.setFlag(entry.key, flag);
                row.insights = result.values;
                row.unsupported_insights = result.unsupported;
                row.invalid_insights = result.invalid;
              } catch (error) {
                if (error?.expiredToken === true) throw error;
                row.insights_error = messageOf(error, secrets);
              }
            }
            items.push(row);
          }
          return { items, invalidRows: page.invalid, moreAvailable: page.nextAfter !== null || page.brokenPaging };
        });
        return truncatedResult({ account: entry.key, project: entry.project, count: media.items.length, moreAvailable: media.moreAvailable, invalid_rows: media.invalidRows, media: media.items });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: token state and expiry per account (auto-refreshed when due), reachability of each configured account and its latest media. Records today's follower and media totals in the state file.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(ctx, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot per configured account: daily followers and media_count (from the recorded history), daily reach, views, accounts_engaged, total_interactions and new_followers inside the API's 30-day range, and monthly posts_published with lifetime post_reach, post_views and post_interactions of the posts published in the month.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(ctx, { from, to }, now()));
      } catch (error) {
        return failure(error);
      }
    }
  );
}
