import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { validateAggregationPipeline } from "./query-validator.js";
import { startOfDay, addDays } from "./period.js";

const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const FORBIDDEN_OPERATORS = new Set(["$where", "$function", "$accumulator"]);
const PERIOD_FORMATS = { month: "%Y-%m", day: "%Y-%m-%d" };

const fieldPath = z.string().regex(FIELD_PATH, "must be a plain field path such as status or customer.plan");

const metricSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    unit: z.string().trim().min(1).max(40),
    database: z.string().trim().min(1),
    collection: z.string().trim().min(1),
    dateField: fieldPath,
    valueExpr: z.union([z.string(), z.number(), z.record(z.any())]).optional(),
    match: z.record(z.any()).optional(),
    dimensions: z.array(fieldPath).max(5).default([]),
    project: z.string().trim().min(1).max(100).optional(),
    granularity: z.enum(["month", "day"]),
  })
  .strict();

const definitionSchema = z.object({ metrics: z.array(metricSchema).min(1) }).strict();

function formatIssues(issues) {
  return issues
    .map((issue) => `${issue.path.length ? issue.path.join(".") : "(root)"}: ${issue.message}`)
    .join("; ");
}

function findForbiddenOperator(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findForbiddenOperator(item);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== "object" || node === null) return null;
  for (const [key, value] of Object.entries(node)) {
    if (FORBIDDEN_OPERATORS.has(key)) return key;
    const found = findForbiddenOperator(value);
    if (found) return found;
  }
  return null;
}

export function metricKey(metric) {
  return metric.project ? `${metric.name}@${metric.project}` : metric.name;
}

export function parseMetricsDefinition(raw, envName) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${envName} is not valid JSON: ${error.message}`);
  }
  const result = definitionSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`Invalid metrics definition in ${envName}: ${formatIssues(result.error.issues)}`);
  }
  const seen = new Set();
  result.data.metrics.forEach((metric, index) => {
    const key = metricKey(metric);
    if (seen.has(key)) {
      throw new Error(
        `Invalid metrics definition in ${envName}: metrics.${index}: duplicate metric "${key}" (name + project must be unique)`
      );
    }
    seen.add(key);
    if (new Set(metric.dimensions).size !== metric.dimensions.length) {
      throw new Error(`Invalid metrics definition in ${envName}: metrics.${index}.dimensions: duplicate dimension`);
    }
    for (const part of ["valueExpr", "match"]) {
      const forbidden = findForbiddenOperator(metric[part]);
      if (forbidden) {
        throw new Error(
          `Invalid metrics definition in ${envName}: metrics.${index}.${part}: operator ${forbidden} is not allowed`
        );
      }
    }
  });
  return result.data.metrics;
}

export function loadMetricsFile(path, envName, readFile = readFileSync) {
  if (path === undefined || path.trim() === "") return null;
  let raw;
  try {
    raw = readFile(resolve(path.trim()), "utf8");
  } catch (error) {
    throw new Error(`Cannot read ${envName} "${path}": ${error.message}`);
  }
  return parseMetricsDefinition(raw, envName);
}

export function assertUniqueAcrossOrganizations(organizations) {
  const owners = new Map();
  for (const [orgKey, config] of organizations) {
    for (const metric of config.metrics ?? []) {
      const key = metricKey(metric);
      if (owners.has(key)) {
        throw new Error(`Metric "${key}" is defined by both "${owners.get(key)}" and "${orgKey}"; series would collide`);
      }
      owners.set(key, orgKey);
    }
  }
}

function rangeCondition(field, from, toExclusive) {
  return {
    $or: [
      { [field]: { $gte: from, $lt: toExclusive } },
      { [field]: { $gte: from.toISOString(), $lt: toExclusive.toISOString() } },
    ],
  };
}

export function buildMetricPipeline(metric, range, timezone, maxRows) {
  const from = startOfDay(range.fromDay, timezone);
  const toExclusive = startOfDay(addDays(range.toDay, 1), timezone);
  const condition = rangeCondition(metric.dateField, from, toExclusive);
  const id = {
    period: {
      $dateToString: {
        format: PERIOD_FORMATS[metric.granularity],
        date: { $convert: { input: `$${metric.dateField}`, to: "date", onError: null, onNull: null } },
        timezone,
        onNull: null,
      },
    },
  };
  const sort = { "_id.period": 1 };
  metric.dimensions.forEach((field, index) => {
    id[`d${index}`] = `$${field}`;
    sort[`_id.d${index}`] = 1;
  });
  return [
    { $match: metric.match ? { $and: [condition, metric.match] } : condition },
    { $group: { _id: id, value: { $sum: metric.valueExpr ?? 1 } } },
    { $sort: sort },
    { $limit: maxRows + 1 },
  ];
}

export function buildBoundaryPipeline(metric, direction) {
  return [
    { $match: { [metric.dateField]: { $ne: null } } },
    { $sort: { [metric.dateField]: direction } },
    { $limit: 1 },
    { $project: { _id: 0, value: `$${metric.dateField}` } },
  ];
}

export function guardMetric(config, metric, pipeline) {
  if (config.allowlist) {
    config.allowlist.assertCollection(metric.database, metric.collection);
  }
  const validation = validateAggregationPipeline(pipeline);
  if (!validation.valid) throw new Error(validation.reason);
  if (config.allowlist) {
    config.allowlist.assertPipeline(pipeline, metric.database);
  }
}
