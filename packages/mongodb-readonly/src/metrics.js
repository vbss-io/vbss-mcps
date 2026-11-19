import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { validateAggregationPipeline } from "./query-validator.js";
import { startOfDay, addDays } from "./period.js";

const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const FORBIDDEN_OPERATORS = new Set(["$where", "$function", "$accumulator"]);
const VALUE_PATH = /^\$[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const PERIOD_FORMATS = { month: "%Y-%m", day: "%Y-%m-%d" };
const RESERVED_DIMENSION = "project";
const IDENTIFIER_SUFFIX = /(Id|_id|ID)$/;
const SENSITIVE_WORDS = new Set([
  "id",
  "email",
  "mail",
  "password",
  "passwd",
  "hash",
  "token",
  "secret",
  "salt",
  "phone",
  "telefone",
  "cpf",
  "cnpj",
  "document",
  "address",
  "endereco",
  "ip",
  "name",
  "nome",
  "username",
  "user",
]);
const SENSITIVE_FRAGMENTS = [
  "email",
  "password",
  "passwd",
  "secret",
  "token",
  "telefone",
  "endereco",
  "username",
  "address",
  "phone",
  "hash",
  "cpf",
  "cnpj",
];

const fieldPath = z.string().regex(FIELD_PATH, "must be a plain field path such as status or customer.plan");

const metricSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    unit: z.string().trim().min(1).max(40),
    database: z.string().trim().min(1),
    collection: z.string().trim().min(1),
    dateField: fieldPath,
    valueExpr: z
      .union([z.string(), z.number(), z.record(z.any())])
      .superRefine((value, ctx) => {
        if (typeof value === "string" && !VALUE_PATH.test(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'must be a "$field.path" string or an object expression',
          });
        }
      })
      .optional(),
    match: z.record(z.any()).optional(),
    dimensions: z.array(fieldPath).max(5).default([]),
    maxDistinct: z.number().int().min(1).max(200).default(50),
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

function words(segment) {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function sensitiveSegment(segment) {
  if (IDENTIFIER_SUFFIX.test(segment)) return "identifier field";
  if (words(segment).some((word) => SENSITIVE_WORDS.has(word))) return "identifier or personal data field";
  const lower = segment.toLowerCase();
  if (SENSITIVE_FRAGMENTS.some((fragment) => lower.includes(fragment))) return "identifier or personal data field";
  return null;
}

export function dimensionProblem(field) {
  if (field.toLowerCase() === RESERVED_DIMENSION) {
    return { reserved: true, reason: `"${RESERVED_DIMENSION}" is a reserved dimension name` };
  }
  for (const segment of field.split(".")) {
    const reason = sensitiveSegment(segment);
    if (reason) return { reserved: false, reason: `"${segment}" looks like an ${reason}` };
  }
  return null;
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
    for (const field of metric.dimensions) {
      const problem = dimensionProblem(field);
      if (!problem) continue;
      const detail = problem.reserved
        ? `field "${field}" in metric "${metric.name}": ${problem.reason}`
        : `field "${field}" is not allowed as a dimension in metric "${metric.name}": ${problem.reason}`;
      throw new Error(`Invalid metrics definition in ${envName}: metrics.${index}.dimensions: ${detail}`);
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

export function buildRangeCondition(field, range, timezone) {
  const from = startOfDay(range.fromDay, timezone);
  const nextDay = addDays(range.toDay, 1);
  const toExclusive = startOfDay(nextDay, timezone);
  return {
    $or: [
      { [field]: { $gte: from, $lt: toExclusive } },
      { [field]: { $gte: range.fromDay, $lt: nextDay } },
    ],
  };
}

function windowMatch(metric, range, timezone) {
  const condition = buildRangeCondition(metric.dateField, range, timezone);
  return metric.match ? { $and: [condition, metric.match] } : condition;
}

function dimensionId(metric) {
  const id = {};
  metric.dimensions.forEach((field, index) => {
    id[`d${index}`] = `$${field}`;
  });
  return id;
}

export function buildMetricPipeline(metric, range, timezone, maxRows) {
  const id = {
    period: {
      $dateToString: {
        format: PERIOD_FORMATS[metric.granularity],
        date: { $convert: { input: `$${metric.dateField}`, to: "date", onError: null, onNull: null } },
        timezone,
        onNull: null,
      },
    },
    ...dimensionId(metric),
  };
  const sort = { "_id.period": 1 };
  metric.dimensions.forEach((field, index) => {
    sort[`_id.d${index}`] = 1;
  });
  return [
    { $match: windowMatch(metric, range, timezone) },
    { $group: { _id: id, value: { $sum: metric.valueExpr ?? 1 } } },
    { $sort: sort },
    { $limit: maxRows + 1 },
  ];
}

export function buildLatestPipeline(metric, range, timezone) {
  return [
    { $match: buildRangeCondition(metric.dateField, range, timezone) },
    { $sort: { [metric.dateField]: -1 } },
    { $limit: 1 },
    { $project: { _id: 0, value: `$${metric.dateField}` } },
  ];
}

export function buildDistinctPipeline(metric, range, timezone) {
  return [
    { $match: windowMatch(metric, range, timezone) },
    { $group: { _id: dimensionId(metric) } },
    { $limit: metric.maxDistinct + 1 },
    { $count: "distinct" },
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
