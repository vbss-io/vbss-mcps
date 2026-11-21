import { z } from "zod";
import { MAX_PAGE_SIZE, MAX_PAGES } from "./tiktok.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { SafeError, errorResult, messageOf, textResult, truncatedResult } from "./util.js";

function resolveAccount(config, name) {
  const byKey = config.accounts.find((item) => item.key === name);
  if (byKey) return byKey;
  const byProject = config.accounts.filter((item) => item.project === name);
  if (byProject.length === 1) return byProject[0];
  const configured = config.accounts.map((item) => item.key).join(", ");
  if (byProject.length > 1) {
    throw new SafeError(`Project "${name}" matches several accounts, use one of: ${configured}`);
  }
  throw new SafeError(`Account "${name}" is not configured. Configured: ${configured}`);
}

export function registerTools(server, { api, store, tokens, config, now = () => new Date() }) {
  const secrets = config.secrets;
  const failure = (error) => errorResult(messageOf(error, secrets));
  const ctx = { api, store, tokens, config };

  server.tool(
    "list_accounts",
    "Lists the TikTok accounts configured in TIKTOK_ACCOUNTS with their totals: follower_count, following_count, likes_count and video_count. No display name, avatar or bio is returned. An account that fails comes back with an error.",
    {},
    async () => {
      const accounts = [];
      for (const entry of config.accounts) {
        try {
          accounts.push({ key: entry.key, project: entry.project, ...(await api.fetchUserStats(entry.key)) });
        } catch (error) {
          accounts.push({ key: entry.key, project: entry.project, error: messageOf(error, secrets) });
        }
      }
      return textResult({ accounts });
    }
  );

  server.tool(
    "list_videos",
    "Per-video performance of a configured account, newest first: id, create_time (ISO), duration, view_count, like_count, comment_count, share_count. Titles and descriptions are never requested or returned.",
    {
      account: z.string().describe("Account key from TIKTOK_ACCOUNTS or its unique project label"),
      limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(MAX_PAGE_SIZE).describe("Videos per page (TikTok allows at most 20)"),
      cursor: z.number().int().min(0).optional().describe("Cursor returned as nextCursor by a previous call"),
      max_pages: z.number().int().min(1).max(MAX_PAGES).default(1).describe("Pages to fetch in this call (at most 10)"),
    },
    async ({ account, limit, cursor, max_pages }) => {
      try {
        const entry = resolveAccount(config, account);
        const result = await api.fetchVideos(entry.key, { limit, cursor: cursor ?? null, maxPages: max_pages });
        return truncatedResult({
          key: entry.key,
          project: entry.project,
          count: result.videos.length,
          pages: result.pages,
          hasMore: result.hasMore,
          nextCursor: result.nextCursor,
          skipped: result.skipped,
          duplicates: result.duplicates,
          degraded: result.degraded,
          videos: result.videos,
        });
      } catch (error) {
        return failure(error);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: credential state per account (valid, expiring when the refresh token has less than 30 days left, expired, unknown when missing), reachability and current totals. Also records today's totals in the state directory history.",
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
    "Source contract v1 snapshot: daily followers, likes_total and videos from the state directory history, and monthly videos_published plus lifetime video_views, video_likes, video_comments, video_shares per configured account. Also records today's totals in the state directory history.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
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
