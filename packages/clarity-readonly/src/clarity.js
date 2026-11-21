import { z } from "zod";
import {
  DEVICES,
  MAX_COUNT,
  MAX_PAGES_PER_SESSION,
  MAX_PERCENT,
  ROW_CAP,
  labelRuleFor,
  sanitizeRow,
} from "./breakdowns.js";
import { shapeError } from "./client.js";
import { pick, toNumber } from "./util.js";

export const DIMENSIONS = ["Browser", "Device", "Country/Region", "OS", "Source", "Medium", "Campaign", "Channel", "URL"];

export const TOTAL_METRICS = [
  { metric: "sessions", unit: "sessions", max: MAX_COUNT },
  { metric: "users", unit: "users", max: MAX_COUNT },
  { metric: "bot_sessions", unit: "sessions", max: MAX_COUNT },
  { metric: "pages_per_session", unit: "pages", max: MAX_PAGES_PER_SESSION },
  { metric: "scroll_depth_avg", unit: "percent", max: MAX_PERCENT },
  { metric: "engagement_time_active", unit: "seconds", max: MAX_COUNT },
  { metric: "dead_clicks", unit: "clicks", max: MAX_COUNT },
  { metric: "rage_clicks", unit: "clicks", max: MAX_COUNT },
  { metric: "quick_backs", unit: "clicks", max: MAX_COUNT },
  { metric: "excessive_scrolls", unit: "events", max: MAX_COUNT },
  { metric: "script_errors", unit: "errors", max: MAX_COUNT },
  { metric: "error_clicks", unit: "clicks", max: MAX_COUNT },
];

export const BLOCK_NAMES = [
  "Traffic",
  "PopularPages",
  "Browser",
  "Device",
  "OS",
  "Country",
  "ReferrerUrl",
  "ScrollDepth",
  "EngagementTime",
  "DeadClickCount",
  "ExcessiveScroll",
  "RageClickCount",
  "QuickbackClick",
  "ScriptErrorCount",
  "ErrorClickCount",
  "PageTitle",
];
export const MAX_BLOCKS = 64;
export const MAX_DROPPED = 1e6;

const CANONICAL_BLOCKS = new Map(BLOCK_NAMES.map((name) => [name.toLowerCase(), name]));
const METRIC_MAX = new Map(TOTAL_METRICS.map(({ metric, max }) => [metric, max]));

const FRICTION_BLOCKS = [
  ["dead_clicks", "DeadClickCount"],
  ["rage_clicks", "RageClickCount"],
  ["quick_backs", "QuickbackClick"],
  ["excessive_scrolls", "ExcessiveScroll"],
  ["script_errors", "ScriptErrorCount"],
  ["error_clicks", "ErrorClickCount"],
];

const Payload = z.array(z.unknown());
const BlockShape = z.object({ metricName: z.string(), information: z.array(z.unknown()) });
const StoredBlock = z.object({
  metric: z.enum(BLOCK_NAMES),
  rows: z.array(z.unknown()).max(ROW_CAP),
  rejectedRows: z.number().int().min(0).max(MAX_DROPPED),
  truncated: z.boolean(),
  unrecognized: z.boolean(),
});
const Dropped = z.object({
  blocks: z.number().int().min(0).max(MAX_DROPPED),
  rows: z.number().int().min(0).max(MAX_DROPPED),
  fields: z.number().int().min(0).max(MAX_DROPPED),
  unrecognized: z.number().int().min(0).max(MAX_DROPPED).default(0),
  deviceLabels: z.number().int().min(0).max(MAX_DROPPED).default(0),
});

export function metricValue(metric, value) {
  if (value === null || value === undefined) return { value: null, invalid: false };
  const number = toNumber(value);
  const max = METRIC_MAX.get(metric);
  if (number === null || max === undefined || number < 0 || number > max) return { value: null, invalid: true };
  return { value: number, invalid: false };
}

function sanitizeBlock(metric, information, labelRule) {
  const rows = [];
  let rejectedRows = Math.max(0, information.length - ROW_CAP);
  let fields = 0;
  let recognized = 0;
  let unknown = 0;
  let deviceLabels = 0;
  for (const raw of information.slice(0, ROW_CAP)) {
    const result = sanitizeRow(raw, labelRule);
    if (result === null) {
      rejectedRows += 1;
      continue;
    }
    rows.push(result.row);
    fields += result.invalidFields;
    recognized += result.recognizedNumeric;
    unknown += result.unknownNumeric;
    deviceLabels += result.deviceLabels;
  }
  const unrecognized = recognized === 0 && unknown > 0;
  return { block: { metric, rows, rejectedRows, truncated: information.length >= ROW_CAP, unrecognized }, fields, deviceLabels };
}

export function parseBlocks(payload, dimensions = []) {
  const parsed = Payload.safeParse(payload);
  if (!parsed.success) throw shapeError();
  const dropped = { blocks: Math.max(0, parsed.data.length - MAX_BLOCKS), rows: 0, fields: 0, unrecognized: 0, deviceLabels: 0 };
  const candidates = new Map();
  for (const item of parsed.data.slice(0, MAX_BLOCKS)) {
    const shape = BlockShape.safeParse(item);
    const metric = shape.success ? CANONICAL_BLOCKS.get(shape.data.metricName.toLowerCase()) : undefined;
    if (metric === undefined) {
      dropped.blocks += 1;
      continue;
    }
    candidates.set(metric, [...(candidates.get(metric) ?? []), shape.data.information]);
  }
  const blocks = [];
  for (const [metric, occurrences] of candidates) {
    if (occurrences.length > 1) {
      dropped.blocks += occurrences.length;
      continue;
    }
    const { block, fields, deviceLabels } = sanitizeBlock(metric, occurrences[0], labelRuleFor(metric, dimensions));
    dropped.rows += block.rejectedRows;
    dropped.fields += fields;
    dropped.deviceLabels += deviceLabels;
    if (block.unrecognized) dropped.unrecognized += 1;
    blocks.push(block);
  }
  return { blocks, dropped };
}

export function validateStoredBlocks(stored, dimensions = []) {
  if (!Array.isArray(stored) || stored.length > MAX_BLOCKS) return null;
  const seen = new Set();
  const blocks = [];
  for (const item of stored) {
    const shape = StoredBlock.safeParse(item);
    if (!shape.success || seen.has(shape.data.metric)) return null;
    seen.add(shape.data.metric);
    const rows = [];
    const labelRule = labelRuleFor(shape.data.metric, dimensions);
    for (const raw of shape.data.rows) {
      const result = sanitizeRow(raw, labelRule);
      if (result === null || result.invalidFields > 0) return null;
      rows.push(result.row);
    }
    const block = { metric: shape.data.metric, rows, rejectedRows: shape.data.rejectedRows,
      truncated: shape.data.truncated,
      unrecognized: shape.data.unrecognized,
    };
    if (JSON.stringify(block) !== JSON.stringify(item)) return null;
    blocks.push(block);
  }
  return blocks;
}

export function noticesOf(blocks, dropped) {
  const notices = blocks.filter((block) => block.unrecognized).map((block) => `block ${block.metric} has no recognized fields`);
  if (dropped.deviceLabels > 0) notices.push(`${dropped.deviceLabels} device label(s) not recognized`);
  return notices;
}

export function unrecognizedBlocksOf(blocks) {
  return blocks.filter((block) => block.unrecognized).map((block) => block.metric);
}

export const RECOGNIZED_DEVICES = new Set(DEVICES.filter((name) => name !== "Unknown"));

export function validateDropped(stored) {
  const parsed = Dropped.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

function findBlock(blocks, name) {
  return blocks.find((block) => block.metric === name);
}

function numeric(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function singleRow(blocks, name) {
  const block = findBlock(blocks, name);
  if (!block || block.rejectedRows > 0 || block.truncated || block.rows.length !== 1) return undefined;
  return block.rows[0];
}

export function extractTotals(blocks) {
  const traffic = singleRow(blocks, "Traffic");
  const totals = {
    sessions: numeric(pick(traffic, "totalSessionCount")),
    users: numeric(pick(traffic, "distinctUserCount")) ?? numeric(pick(traffic, "distantUserCount")),
    bot_sessions: numeric(pick(traffic, "totalBotSessionCount")),
    pages_per_session: numeric(pick(traffic, "pagesPerSessionPercentage")),
    scroll_depth_avg: numeric(pick(singleRow(blocks, "ScrollDepth"), "averageScrollDepth")),
    engagement_time_active: numeric(pick(singleRow(blocks, "EngagementTime"), "activeTime")),
  };
  for (const [metric, block] of FRICTION_BLOCKS) {
    totals[metric] = numeric(pick(singleRow(blocks, block), "subTotal"));
  }
  return totals;
}

function labelOf(row) {
  const label = pick(row, "Device") ?? pick(row, "name");
  return typeof label === "string" ? label : null;
}

export function extractDevices(blocks) {
  const traffic = findBlock(blocks, "Traffic");
  if (!traffic || traffic.rejectedRows > 0 || traffic.truncated || traffic.rows.length === 0) return null;
  const devices = {};
  const unlabeled = [];
  let labeledRows = 0;
  for (const row of traffic.rows) {
    const name = labelOf(row);
    const sessions = numeric(pick(row, "totalSessionCount"));
    if (name === null) {
      unlabeled.push(sessions);
      continue;
    }
    labeledRows += 1;
    const known = Object.hasOwn(devices, name);
    if (sessions === null || (known && devices[name] === null)) {
      devices[name] = null;
      continue;
    }
    const total = (known ? devices[name] : 0) + sessions;
    devices[name] = total > MAX_COUNT ? null : total;
  }
  const names = Object.keys(devices);
  if (!names.some((name) => RECOGNIZED_DEVICES.has(name))) return null;
  if (unlabeled.length === 0) return devices;
  const values = names.map((name) => devices[name]);
  if (labeledRows < 2 || unlabeled.length > 1 || unlabeled[0] === null || values.includes(null)) return null;
  const sum = values.reduce((total, value) => total + value, 0);
  return sum === unlabeled[0] ? devices : null;
}
