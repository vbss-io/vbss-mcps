import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { validateAggregationPipeline } from "./query-validator.js";
import { startOfDay, addDays } from "./period.js";

const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const VALUE_PATH = /^\$[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/;
const PERIOD_FORMATS = { month: "%Y-%m", day: "%Y-%m-%d" };
const RESERVED_DIMENSION = "project";
export const NON_DATE_LIMIT = 10000;
const ALLOWED_OPERATORS = new Set([
  "$add",
  "$subtract",
  "$multiply",
  "$divide",
  "$abs",
  "$round",
  "$cond",
  "$ifNull",
  "$eq",
  "$ne",
  "$gt",
  "$gte",
  "$lt",
  "$lte",
  "$and",
  "$or",
  "$not",
  "$in",
  "$nin",
  "$exists",
  "$type",
  "$toDouble",
  "$toInt",
  "$toLong",
  "$toDecimal",
]);
const COMPARISON_CONDITIONS = new Set(["$eq", "$ne", "$gt", "$gte", "$lt", "$lte", "$exists", "$type"]);
const COND_BRANCHES = new Set(["if", "then", "else"]);
const DENIED_TOKENS = ["ip", "cep", "rg", "dob", "ssn", "pix", "cpf", "cnpj"];
const DENIED_FRAGMENTS = [
  "email",
  "mail",
  "password",
  "passwd",
  "senha",
  "hash",
  "token",
  "secret",
  "salt",
  "phone",
  "telefone",
  "celular",
  "cpf",
  "cnpj",
  "document",
  "documento",
  "address",
  "remoteaddr",
  "endereco",
  "name",
  "nome",
  "user",
  "login",
  "birth",
  "nascimento",
  "chavepix",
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
    minGroupSize: z.number().int().min(1).max(1000).default(5),
    allowDimensions: z.array(fieldPath).max(5).default([]),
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
  const normalized = segment.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (normalized === "uid" || /ids?$/.test(normalized)) return "identifier field";
  const edgeToken = DENIED_TOKENS.some((token) => normalized.startsWith(token) || normalized.endsWith(token));
  if (edgeToken || /ipv[46]/.test(normalized) || words(segment).some((word) => DENIED_TOKENS.includes(word))) {
    return "identifier or personal data field";
  }
  if (DENIED_FRAGMENTS.some((fragment) => normalized.includes(fragment))) return "identifier or personal data field";
  return null;
}

function fieldProblem(field) {
  for (const segment of field.split(".")) {
    const reason = sensitiveSegment(segment);
    if (reason) return `"${segment}" looks like an ${reason}`;
  }
  return null;
}

export function dimensionProblem(field) {
  if (field.toLowerCase() === RESERVED_DIMENSION) {
    return { reserved: true, reason: `"${RESERVED_DIMENSION}" is a reserved dimension name` };
  }
  const reason = fieldProblem(field);
  return reason ? { reserved: false, reason } : null;
}

export function overriddenDimensions(metric) {
  return metric.allowDimensions.filter((field) => dimensionProblem(field) !== null);
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstProblem(items, check) {
  for (const item of items) {
    const problem = check(item);
    if (problem) return problem;
  }
  return null;
}

function operatorProblem(key) {
  return ALLOWED_OPERATORS.has(key) ? `operator ${key} is not allowed at this position` : `operator ${key} is not allowed`;
}

function variableProblem(text) {
  return `variable ${text.split(".")[0]} is not allowed`;
}

function literalProblem(value) {
  if (typeof value === "string") return value.startsWith("$$") ? variableProblem(value) : null;
  if (value === null || typeof value === "number" || typeof value === "boolean") return null;
  return "only string, number, boolean or null literals are allowed";
}

function valueProblem(value) {
  return Array.isArray(value) ? firstProblem(value, literalProblem) : literalProblem(value);
}

function expressionProblem(node, fields) {
  if (typeof node === "string") {
    if (node.startsWith("$$")) return variableProblem(node);
    if (!node.startsWith("$")) return null;
    if (!VALUE_PATH.test(node)) return `"${node}" is not a plain "$field.path" reference`;
    fields.push(node.slice(1));
    return null;
  }
  if (Array.isArray(node)) return firstProblem(node, (item) => expressionProblem(item, fields));
  if (!isPlainObject(node)) return literalProblem(node);
  const keys = Object.keys(node);
  const refused = keys.find((key) => key.startsWith("$") && !ALLOWED_OPERATORS.has(key));
  if (refused) return operatorProblem(refused);
  if (keys.length !== 1 || !keys[0].startsWith("$")) {
    return "an expression object must have exactly one operator key";
  }
  const [operator] = keys;
  const argument = node[operator];
  if (operator === "$cond" && isPlainObject(argument)) {
    const branches = Object.keys(argument);
    const unknown = branches.find((branch) => !COND_BRANCHES.has(branch));
    if (unknown) return `$cond only takes if, then and else, got "${unknown}"`;
    return firstProblem(Object.values(argument), (item) => expressionProblem(item, fields));
  }
  return expressionProblem(argument, fields);
}

function conditionProblem(value) {
  if (!isPlainObject(value)) return valueProblem(value);
  const entries = Object.entries(value);
  if (entries.length === 0) return "a condition object needs at least one operator";
  return firstProblem(entries, ([key, argument]) => {
    if (!key.startsWith("$")) return `"${key}" must be written as a dotted field path`;
    if (COMPARISON_CONDITIONS.has(key)) return valueProblem(argument);
    if (key === "$in" || key === "$nin") return Array.isArray(argument) ? valueProblem(argument) : `${key} takes an array`;
    if (key === "$not") return isPlainObject(argument) ? conditionProblem(argument) : "$not takes an operator object";
    return operatorProblem(key);
  });
}

function queryProblem(node, fields) {
  if (!isPlainObject(node)) return "each condition must be an object";
  return firstProblem(Object.entries(node), ([key, value]) => {
    if (key === "$and" || key === "$or") {
      if (!Array.isArray(value)) return `${key} takes an array of conditions`;
      return firstProblem(value, (item) => queryProblem(item, fields));
    }
    if (key === "$expr") return expressionProblem(value, fields);
    if (key.startsWith("$")) return operatorProblem(key);
    if (!FIELD_PATH.test(key)) return `"${key}" is not a plain field path`;
    fields.push(key);
    return conditionProblem(value);
  });
}

function inspectPart(metric, part) {
  const fields = [];
  if (metric[part] === undefined) return { fields, problem: null };
  const problem = part === "valueExpr" ? expressionProblem(metric[part], fields) : queryProblem(metric[part], fields);
  return { fields, problem };
}

const SHARED_COLLECTION_FIELDS = [
  "dimensions",
  "minGroupSize",
  "match",
  "granularity",
  "dateField",
  "maxDistinct",
  "allowDimensions",
  "project",
];

function shapeDifference(a, b) {
  const comparable = (metric, field) => {
    const value = metric[field];
    return JSON.stringify(Array.isArray(value) ? [...value].sort() : value ?? null);
  };
  return SHARED_COLLECTION_FIELDS.find((field) => comparable(a, field) !== comparable(b, field)) ?? null;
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
  const fail = (index, part, detail) => {
    throw new Error(`Invalid metrics definition in ${envName}: metrics.${index}${part ? `.${part}` : ""}: ${detail}`);
  };
  const seen = new Set();
  const collections = new Map();
  result.data.metrics.forEach((metric, index) => {
    const key = metricKey(metric);
    if (seen.has(key)) fail(index, "", `duplicate metric "${key}" (name + project must be unique)`);
    seen.add(key);
    if (new Set(metric.dimensions).size !== metric.dimensions.length) fail(index, "dimensions", "duplicate dimension");
    for (const field of metric.allowDimensions) {
      if (!metric.dimensions.includes(field)) {
        fail(index, "allowDimensions", `field "${field}" is not a dimension of metric "${metric.name}"`);
      }
    }
    for (const field of metric.dimensions) {
      const problem = dimensionProblem(field);
      if (!problem) continue;
      if (!problem.reserved && metric.allowDimensions.includes(field)) continue;
      const detail = problem.reserved
        ? `field "${field}" in metric "${metric.name}": ${problem.reason}`
        : `field "${field}" is not allowed as a dimension in metric "${metric.name}": ${problem.reason}`;
      fail(index, "dimensions", detail);
    }
    const dateReason = fieldProblem(metric.dateField);
    if (dateReason) {
      fail(index, "dateField", `field "${metric.dateField}" is not allowed in metric "${metric.name}": ${dateReason}`);
    }
    for (const part of ["valueExpr", "match"]) {
      const { fields, problem } = inspectPart(metric, part);
      if (problem) fail(index, part, `${problem} in metric "${metric.name}"`);
      for (const field of fields) {
        const reason = fieldProblem(field);
        if (reason) fail(index, part, `field "${field}" is not allowed in metric "${metric.name}": ${reason}`);
      }
    }
    const collection = `${metric.database}.${metric.collection}`;
    const owner = collections.get(collection);
    const difference = owner ? shapeDifference(owner, metric) : null;
    if (difference) {
      fail(
        index,
        "collection",
        `metrics "${metricKey(owner)}" and "${metricKey(metric)}" both use collection "${collection}" but differ in ${difference}; metrics on the same collection may differ only in name, unit and valueExpr`
      );
    }
    if (!owner) collections.set(collection, metric);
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
  return {
    [field]: {
      $type: "date",
      $gte: startOfDay(range.fromDay, timezone),
      $lt: startOfDay(addDays(range.toDay, 1), timezone),
    },
  };
}

function withMetricMatch(metric, condition) {
  return metric.match ? { $and: [condition, metric.match] } : condition;
}

function windowMatch(metric, range, timezone) {
  return withMetricMatch(metric, buildRangeCondition(metric.dateField, range, timezone));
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
        date: `$${metric.dateField}`,
        timezone,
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
    { $group: { _id: id, value: { $sum: metric.valueExpr ?? 1 }, count: { $sum: 1 } } },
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

export function buildNonDatePipeline(metric, range) {
  const condition = { [metric.dateField]: { $type: "string", $gte: range.fromDay, $lt: addDays(range.toDay, 1) } };
  return [{ $match: withMetricMatch(metric, condition) }, { $limit: NON_DATE_LIMIT + 1 }, { $count: "nonDate" }];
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
