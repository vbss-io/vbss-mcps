import { isBudgetError } from "./deadline.js";
import { siteUrlPath } from "./gsc.js";
import { safeContentType, safeSitemapPath } from "./pii.js";
import { compareStrings, errorClass, int64Of } from "./util.js";

export const MAX_CHILD_SITEMAPS = 20;
const HOUR_MS = 3600000;

export async function listSitemaps(ctx, site) {
  const base = `${siteUrlPath(site.siteUrl)}/sitemaps`;
  const listed = (await ctx.client.request("GET", base)).sitemap ?? [];
  const sitemaps = new Map();
  for (const entry of listed) {
    if (entry?.path) sitemaps.set(entry.path, entry);
  }
  const indexes = listed.filter((entry) => entry?.isSitemapsIndex && entry.path).slice(0, MAX_CHILD_SITEMAPS);
  for (const index of indexes) {
    const children = (await ctx.client.request("GET", `${base}?sitemapIndex=${encodeURIComponent(index.path)}`)).sitemap ?? [];
    for (const child of children) {
      if (child?.path && !sitemaps.has(child.path)) sitemaps.set(child.path, child);
    }
  }
  return [...sitemaps.values()];
}

function ageHours(value, nowMs) {
  if (!value) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.round(((nowMs - time) / HOUR_MS) * 10) / 10);
}

function point(day, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return { from: day, to: day, value: null, completeness: "unknown" };
  return { from: day, to: day, value, completeness: "complete" };
}

export async function collectSitemaps(ctx, site, today, tally = { missed: 0 }) {
  const label = `${site.project} (${site.siteUrl})`;
  let entries;
  try {
    entries = await listSitemaps(ctx, site);
  } catch (error) {
    if (isBudgetError(error)) {
      tally.missed += 1;
      return { series: [], notes: [] };
    }
    return { series: [], notes: [`${label}: sitemaps list failed, ${errorClass(error, "sitemaps")}`] };
  }
  const nowMs = ctx.now().getTime();
  const series = [];
  const seen = new Set();
  for (const entry of entries) {
    const sitemap = safeSitemapPath(entry.path);
    if (seen.has(sitemap)) continue;
    seen.add(sitemap);
    const dims = { project: site.project, sitemap };
    series.push(
      { metric: "sitemap_errors", unit: "count", dimensions: dims, points: [point(today, int64Of(entry.errors))] },
      { metric: "sitemap_warnings", unit: "count", dimensions: dims, points: [point(today, int64Of(entry.warnings))] },
      { metric: "sitemap_age_since_download", unit: "hours", dimensions: dims, points: [point(today, ageHours(entry.lastDownloaded, nowMs))] },
      {
        metric: "sitemap_pending",
        unit: "count",
        dimensions: dims,
        points: [point(today, typeof entry.isPending === "boolean" ? Number(entry.isPending) : null)],
      }
    );
    const types = new Set();
    for (const content of [...(entry.contents ?? [])].sort((a, b) => compareStrings(String(a?.type), String(b?.type)))) {
      if (!content?.type) continue;
      const contentType = safeContentType(content.type);
      if (types.has(contentType)) continue;
      types.add(contentType);
      series.push({
        metric: "sitemap_submitted_urls",
        unit: "urls",
        dimensions: { ...dims, contentType },
        points: [point(today, int64Of(content.submitted))],
      });
    }
  }
  const notes = entries.length === 0 ? [`${label}: no sitemaps are submitted for this property`] : [];
  return { series, notes };
}
