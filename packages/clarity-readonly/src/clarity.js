import { pick, sanitizeRow } from "./util.js";

export const DIMENSIONS = ["Browser", "Device", "Country/Region", "OS", "Source", "Medium", "Campaign", "Channel", "URL"];

export const TOTAL_METRICS = [
  { metric: "sessions", unit: "sessions" },
  { metric: "users", unit: "users" },
  { metric: "bot_sessions", unit: "sessions" },
  { metric: "pages_per_session", unit: "pages" },
  { metric: "scroll_depth_avg", unit: "percent" },
  { metric: "engagement_time_active", unit: "seconds" },
  { metric: "dead_clicks", unit: "clicks" },
  { metric: "rage_clicks", unit: "clicks" },
  { metric: "quick_backs", unit: "clicks" },
  { metric: "excessive_scrolls", unit: "events" },
  { metric: "script_errors", unit: "errors" },
  { metric: "error_clicks", unit: "clicks" },
];

const FRICTION_BLOCKS = [
  ["dead_clicks", "DeadClickCount"],
  ["rage_clicks", "RageClickCount"],
  ["quick_backs", "QuickbackClick"],
  ["excessive_scrolls", "ExcessiveScroll"],
  ["script_errors", "ScriptErrorCount"],
  ["error_clicks", "ErrorClickCount"],
];

export function parseBlocks(payload) {
  if (!Array.isArray(payload)) {
    throw new Error("unexpected response shape: expected an array of metric blocks");
  }
  return payload
    .filter((block) => block && typeof block.metricName === "string")
    .map((block) => ({
      metric: block.metricName,
      rows: (Array.isArray(block.information) ? block.information : []).map(sanitizeRow),
    }));
}

function findBlock(blocks, name) {
  return blocks.find((block) => block.metric.toLowerCase() === name.toLowerCase());
}

function numeric(value) {
  return typeof value === "number" ? value : null;
}

function firstRow(blocks, name) {
  return findBlock(blocks, name)?.rows[0];
}

export function extractTotals(blocks) {
  const traffic = firstRow(blocks, "Traffic");
  const totals = {
    sessions: numeric(pick(traffic, "totalSessionCount")),
    users: numeric(pick(traffic, "distinctUserCount", "distantUserCount")),
    bot_sessions: numeric(pick(traffic, "totalBotSessionCount")),
    pages_per_session: numeric(pick(traffic, "pagesPerSessionPercentage")),
    scroll_depth_avg: numeric(pick(firstRow(blocks, "ScrollDepth"), "averageScrollDepth")),
    engagement_time_active: numeric(pick(firstRow(blocks, "EngagementTime"), "activeTime")),
  };
  for (const [metric, block] of FRICTION_BLOCKS) {
    totals[metric] = numeric(pick(firstRow(blocks, block), "subTotal"));
  }
  return totals;
}

export function extractDevices(blocks) {
  const traffic = findBlock(blocks, "Traffic");
  if (!traffic) return null;
  const devices = {};
  for (const row of traffic.rows) {
    const name = String(pick(row, "Device") ?? "Unknown").replace(/[^A-Za-z0-9_.-]/g, "_") || "Unknown";
    const sessions = numeric(pick(row, "totalSessionCount"));
    if (sessions === null || devices[name] === null) {
      devices[name] = null;
    } else {
      devices[name] = (devices[name] ?? 0) + sessions;
    }
  }
  return devices;
}
