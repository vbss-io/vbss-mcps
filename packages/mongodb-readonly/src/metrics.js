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
const MATCH_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MATCH_IN_LIMIT = 20;
const NEVER_MATCH_FRAGMENTS = [
  "email",
  "name",
  "nome",
  "user",
  "login",
  "phone",
  "cpf",
  "cnpj",
  "document",
  "address",
  "birth",
  "password",
  "token",
  "customer",
  "client",
  "cliente",
  "pessoa",
  "person",
  "account",
  "session",
  "device",
  "owner",
  "usuario",
  "member",
];
const NEVER_MATCH_EXACT = ["id", "uid"];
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
      .union([z.string(), z.number(), z.record(z.string(), z.any())])
      .superRefine((value, ctx) => {
        if (typeof value === "string" && !VALUE_PATH.test(value)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'must be a "$field.path" string or an object expression',
          });
        }
      })
      .optional(),
    match: z.record(z.string(), z.any()).optional(),
    dimensions: z.array(fieldPath).max(5).default([]),
    maxDistinct: z.number().int().min(1).max(200).default(50),
    minGroupSize: z.number().int().min(1).max(1000).default(5),
    allowDimensions: z.array(fieldPath).max(5).default([]),
    allowMatch: z.array(fieldPath).max(1).default([]),
    project: z.string().trim().min(1).max(100).optional(),
    granularity: z.enum(["month", "day"]),
    emptyAsZero: z.boolean().default(false),
  })
  .strict()
  .superRefine((metric, ctx) => {
    if (metric.emptyAsZero && metric.minGroupSize !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["emptyAsZero"],
        message: "emptyAsZero needs minGroupSize 1, otherwise a zero would reveal that a small group was withheld",
      });
    }
  });

const definitionSchema = z.object({ metrics: z.array(metricSchema).min(1) }).strict();

const LEGACY_EXPECTED = { int: "integer", record: "object" };
const LEGACY_SIZE = {
  string: { too_small: "String must contain at least {n} character(s)", too_big: "String must contain at most {n} character(s)" },
  array: { too_small: "Array must contain at least {n} element(s)", too_big: "Array must contain at most {n} element(s)" },
  number: { too_small: "Number must be greater than or equal to {n}", too_big: "Number must be less than or equal to {n}" },
};

function receivedType(input) {
  if (input === null) return "null";
  if (Array.isArray(input)) return "array";
  if (typeof input === "number") return Number.isNaN(input) ? "nan" : "number";
  return typeof input;
}

function legacyMessage(issue) {
  if (issue.input === undefined && (issue.code === "invalid_type" || issue.code === "invalid_value")) return "Required";
  if (issue.code === "invalid_type") {
    const expected = LEGACY_EXPECTED[issue.expected] ?? issue.expected;
    const received = issue.expected === "int" && typeof issue.input === "number" ? "float" : receivedType(issue.input);
    return `Expected ${expected}, received ${received}`;
  }
  if ((issue.code === "too_small" || issue.code === "too_big") && issue.inclusive !== false && !issue.exact) {
    const template = LEGACY_SIZE[issue.origin]?.[issue.code];
    if (template) return template.replace("{n}", String(issue.code === "too_small" ? issue.minimum : issue.maximum));
  }
  if (issue.code === "unrecognized_keys") return `Unrecognized key(s) in object: ${issue.keys.map((key) => `'${key}'`).join(", ")}`;
  if (issue.code === "invalid_value") {
    const options = issue.values.map((value) => (typeof value === "string" ? `'${value}'` : value)).join(" | ");
    return `Invalid enum value. Expected ${options}, received '${issue.input}'`;
  }
  if (issue.code === "invalid_union") return "Invalid input";
  return undefined;
}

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

function normalizeSegment(segment) {
  return segment.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function identifierRule(normalized) {
  return normalized === "uid" || /ids?$/.test(normalized);
}

function personalDataRule(segment, normalized) {
  const edgeToken = DENIED_TOKENS.some((token) => normalized.startsWith(token) || normalized.endsWith(token));
  if (edgeToken || /ipv[46]/.test(normalized) || words(segment).some((word) => DENIED_TOKENS.includes(word))) return true;
  return DENIED_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function sensitiveSegment(segment) {
  const normalized = normalizeSegment(segment);
  if (identifierRule(normalized)) return "identifier field";
  return personalDataRule(segment, normalized) ? "identifier or personal data field" : null;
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

export function matchFieldProblem(field) {
  for (const segment of field.split(".")) {
    const normalized = normalizeSegment(segment);
    if (NEVER_MATCH_EXACT.includes(normalized) || NEVER_MATCH_FRAGMENTS.some((fragment) => normalized.includes(fragment))) {
      return `"${segment}" looks like personal data and can never be allowed in allowMatch`;
    }
    if (personalDataRule(segment, normalized)) {
      return `"${segment}" is not a plain identifier field; allowMatch only lifts the rule for names ending in id or ids`;
    }
  }
  return null;
}

export function overriddenMatch(metric) {
  return [...metric.allowMatch];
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

function matchLiteralProblem(value) {
  if (typeof value === "string") return MATCH_VALUE.test(value) ? null : `string values must match ${MATCH_VALUE}`;
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return null;
  return "values must be literal strings, numbers or booleans";
}

function literalValues(values) {
  const problem = firstProblem(values, matchLiteralProblem);
  return problem ? { problem } : { values };
}

function matchValues(condition) {
  if (!isPlainObject(condition)) return literalValues([condition]);
  const entries = Object.entries(condition);
  const [operator, argument] = entries[0] ?? [];
  if (entries.length !== 1 || (operator !== "$eq" && operator !== "$in")) {
    return { problem: "only a literal, $eq or $in of literals is allowed (no ranges, $expr, $ne, $nin or $exists)" };
  }
  if (operator === "$eq") return literalValues([argument]);
  if (!Array.isArray(argument) || argument.length === 0 || argument.length > MATCH_IN_LIMIT) {
    return { problem: `$in takes an array of 1 to ${MATCH_IN_LIMIT} literals` };
  }
  return literalValues(argument);
}

function allowMatchProblem(metric) {
  for (const field of metric.allowMatch) {
    if (metric.dimensions.includes(field)) {
      return `field "${field}" cannot be both a dimension and an allowMatch field in metric "${metric.name}"`;
    }
    const reason = matchFieldProblem(field);
    if (reason) return `field "${field}" is not allowed in allowMatch of metric "${metric.name}": ${reason}`;
    if (!isPlainObject(metric.match) || !Object.hasOwn(metric.match, field)) {
      return `field "${field}" must appear in the match of metric "${metric.name}" as a top-level condition`;
    }
    const { problem } = matchValues(metric.match[field]);
    if (problem) return `field "${field}" in the match of metric "${metric.name}": ${problem}`;
  }
  return null;
}

function withoutTenantMatch(metric) {
  if (!metric.match) return metric;
  const rest = Object.entries(metric.match).filter(([key]) => !metric.allowMatch.includes(key));
  return { ...metric, match: Object.fromEntries(rest) };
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
  "allowMatch",
  "project",
  "emptyAsZero",
];
const SHARED_COLLECTION_RULE =
  "metrics on the same collection may differ only in name, unit and valueExpr (and, when both declare the same allowMatch field, in that field's value and in project)";

function tenantScoped(a, b) {
  return a.allowMatch.length === 1 && b.allowMatch.length === 1 && a.allowMatch[0] === b.allowMatch[0];
}

function sharedView(metric) {
  const { project, ...rest } = withoutTenantMatch(metric);
  return rest;
}

function tenantOverlap(a, b) {
  const [field] = a.allowMatch;
  const left = matchValues(a.match[field]).values;
  const right = matchValues(b.match[field]).values;
  const folded = (values) => new Set(values.map((value) => (typeof value === "string" ? value.toLowerCase() : value)));
  const leftFolded = folded(left);
  const common = [...folded(right)].filter((value) => leftFolded.has(value)).length;
  const exactRight = new Set(right);
  const identical = new Set(left).size === exactRight.size && left.every((value) => exactRight.has(value));
  return common > 0 && !identical;
}

function shapeDifference(a, b) {
  const comparable = (metric, field) => {
    const value = metric[field];
    return JSON.stringify(Array.isArray(value) ? [...value].sort() : value ?? null);
  };
  const relaxed = tenantScoped(a, b);
  const [left, right] = relaxed ? [sharedView(a), sharedView(b)] : [a, b];
  const field = SHARED_COLLECTION_FIELDS.find((item) => comparable(left, item) !== comparable(right, item));
  if (field) return `differ in ${field}; ${SHARED_COLLECTION_RULE}`;
  if (relaxed && tenantOverlap(a, b)) {
    return `share some allowMatch values of "${a.allowMatch[0]}"; the values of metrics on the same collection must be disjoint or identical`;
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
  const result = definitionSchema.safeParse(parsed, { error: legacyMessage });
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
    const tenantProblem = allowMatchProblem(metric);
    if (tenantProblem) fail(index, "allowMatch", tenantProblem);
    const inspected = withoutTenantMatch(metric);
    for (const part of ["valueExpr", "match"]) {
      const { fields, problem } = inspectPart(inspected, part);
      if (problem) fail(index, part, `${problem} in metric "${metric.name}"`);
      for (const field of fields) {
        const reason = fieldProblem(field);
        if (reason) fail(index, part, `field "${field}" is not allowed in metric "${metric.name}": ${reason}`);
      }
    }
    const collection = `${metric.database}.${metric.collection}`;
    const owners = collections.get(collection) ?? [];
    for (const owner of owners) {
      const difference = shapeDifference(owner, metric);
      if (difference) {
        fail(
          index,
          "collection",
          `metrics "${metricKey(owner)}" and "${metricKey(metric)}" both use collection "${collection}" but ${difference}`
        );
      }
    }
    collections.set(collection, [...owners, metric]);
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
    { $match: windowMatch(metric, range, timezone) },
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
