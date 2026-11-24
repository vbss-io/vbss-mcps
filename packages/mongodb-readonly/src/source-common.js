import { guardMetric } from "./metrics.js";

export const CONTRACT_VERSION = 1;

export const ORG_BUDGET_MS = 75000;
const MAX_TIME_MS = 60000;
const MAX_ERROR_CODE = 99999;
const TIMEOUT_PATTERN = /timed out|timeout|MaxTimeMSExpired/i;
const ERROR_CLASSES = [
  [(view) => view.code === 50 || TIMEOUT_PATTERN.test(`${view.codeName} ${view.name}`), "timeout"],
  [(view) => view.code === 13 || view.codeName === "Unauthorized", "not authorized"],
  [(view) => view.code === 18 || view.codeName === "AuthenticationFailed", "authentication failed"],
  [(view) => view.code === 241 || view.codeName === "ConversionFailure", "conversion failed"],
  [(view) => /Network|ServerSelection/.test(view.name), "connection failed"],
];
const NAME_SHAPE = /^[A-Za-z]{1,40}$/;
const GENERIC_FAILURE = "aggregation failed";

export class GuardError extends Error {}

const budgetErrors = new WeakSet();

export class BudgetTimeoutError extends Error {
  constructor() {
    super("budget timeout");
    this.name = "BudgetTimeoutError";
    budgetErrors.add(this);
  }
}

export function isBudgetTimeout(error) {
  return budgetErrors.has(error);
}

export function withDeadline(work, ms) {
  let timer;
  const expiry = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BudgetTimeoutError()), ms);
  });
  work.catch(() => {});
  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}

export function guard(config, metric, pipeline) {
  try {
    guardMetric(config, metric, pipeline);
  } catch (error) {
    throw new GuardError(error.message);
  }
}

function readProperty(error, name) {
  try {
    return error[name];
  } catch {
    return undefined;
  }
}

function errorView(error) {
  const code = readProperty(error, "code");
  const codeName = readProperty(error, "codeName");
  const name = readProperty(error, "name");
  return {
    code: Number.isInteger(code) && code >= 0 && code <= MAX_ERROR_CODE ? code : null,
    codeName: typeof codeName === "string" && NAME_SHAPE.test(codeName) ? codeName : "",
    name: typeof name === "string" && NAME_SHAPE.test(name) ? name : "",
  };
}

export function describeError(error) {
  try {
    if (error instanceof GuardError) return error.message;
    if (typeof error !== "object" || error === null) return GENERIC_FAILURE;
    const view = errorView(error);
    const matched = ERROR_CLASSES.find(([matches]) => matches(view));
    if (matched) return matched[1];
    return view.code === null ? GENERIC_FAILURE : `${GENERIC_FAILURE} (code ${view.code})`;
  } catch {
    return GENERIC_FAILURE;
  }
}

export function metricOrgs(clientManager) {
  return clientManager
    .getOrganizations()
    .map((org) => ({ key: org.key, config: clientManager.getOrgConfig(org.key) }))
    .filter((org) => Array.isArray(org.config.metrics) && org.config.metrics.length > 0);
}

export async function runAggregate(clientManager, org, metric, pipeline, maxTimeMS = MAX_TIME_MS) {
  const db = await clientManager.getDatabase(org, metric.database);
  return db.collection(metric.collection).aggregate(pipeline, { maxTimeMS }).toArray();
}

export function granularNote(metric) {
  return `dimension too granular (more than ${metric.maxDistinct} distinct values of ${metric.dimensions.join(", ")}`;
}


const RAW_ERROR_CLASSES = [
  [(error) => error.code === 50 || TIMEOUT_PATTERN.test(`${error.codeName} ${error.name}`), "timeout"],
  [(error) => error.code === 13 || error.codeName === "Unauthorized", "not authorized"],
  [(error) => error.code === 18 || error.codeName === "AuthenticationFailed", "authentication failed"],
  [(error) => error.code === 241 || error.codeName === "ConversionFailure", "conversion failed"],
  [(error) => /Network|ServerSelection/.test(String(error.name)), "connection failed"],
];

export function describeErrorRaw(error) {
  if (error instanceof GuardError) return error.message;
  if (typeof error !== "object" || error === null) return "aggregation failed";
  const known = RAW_ERROR_CLASSES.find(([matches]) => matches(error));
  if (known) return known[1];
  return Number.isInteger(error.code) ? `aggregation failed (code ${error.code})` : "aggregation failed";
}
