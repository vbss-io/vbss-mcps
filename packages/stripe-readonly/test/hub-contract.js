const CREDENTIAL_STATES = ["valid", "expiring", "expired", "unknown"];
const COMPLETENESS_LEVELS = ["complete", "partial", "unknown"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function fail(path, expected) {
  throw new Error(`source contract: ${path} must be ${expected}`);
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const record = (value, path) => (isRecord(value) ? value : fail(path, "an object"));
const text = (value, path) => (typeof value === "string" && value.length > 0 ? value : fail(path, "a non-empty string"));
const iso = (value, path) => (typeof value === "string" && ISO_DATE.test(value) && !Number.isNaN(Date.parse(value)) ? value : fail(path, "an ISO date"));
const isoOrNull = (value, path) => (value === null ? null : iso(value, path));
const bool = (value, path) => (typeof value === "boolean" ? value : fail(path, "a boolean"));
const enumOf = (value, allowed, path) => (typeof value === "string" && allowed.includes(value) ? value : fail(path, `one of ${allowed.join(", ")}`));

function strings(value, path) {
  if (!Array.isArray(value)) return fail(path, "an array of strings");
  return value.map((item, index) => (typeof item === "string" ? item : fail(`${path}[${index}]`, "a string")));
}

function version(source) {
  if (source.contractVersion !== 1) fail("contractVersion", "1");
}

function detailValue(value, path) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  return typeof value === "number" && Number.isFinite(value) ? value : fail(path, "a string, finite number, boolean or null");
}

function point(value, path) {
  const source = record(value, path);
  const metric = source.value;
  const amount = metric === null ? null : typeof metric === "number" && Number.isFinite(metric) ? metric : fail(`${path}.value`, "a finite number or null");
  return {
    from: iso(source.from, `${path}.from`),
    to: iso(source.to, `${path}.to`),
    value: amount,
    completeness: enumOf(source.completeness, COMPLETENESS_LEVELS, `${path}.completeness`),
  };
}

function series(value, path) {
  const source = record(value, path);
  const rawDimensions = record(source.dimensions, `${path}.dimensions`);
  const dimensions = {};
  for (const [key, entry] of Object.entries(rawDimensions)) {
    dimensions[key] = typeof entry === "string" ? entry : fail(`${path}.dimensions.${key}`, "a string");
  }
  if (!Array.isArray(source.points)) return fail(`${path}.points`, "an array");
  return {
    metric: text(source.metric, `${path}.metric`),
    unit: text(source.unit, `${path}.unit`),
    dimensions,
    points: source.points.map((item, index) => point(item, `${path}.points[${index}]`)),
  };
}

export function parseSourceHealth(value) {
  const source = record(value, "health");
  version(source);
  const credential = record(source.credential, "credential");
  const coverage = record(source.coverage, "coverage");
  const rawDetails = record(source.details, "details");
  const details = {};
  for (const [key, entry] of Object.entries(rawDetails)) details[key] = detailValue(entry, `details.${key}`);
  return {
    contractVersion: 1,
    ok: bool(source.ok, "ok"),
    checkedAt: iso(source.checkedAt, "checkedAt"),
    credential: {
      state: enumOf(credential.state, CREDENTIAL_STATES, "credential.state"),
      expiresAt: isoOrNull(credential.expiresAt, "credential.expiresAt"),
    },
    coverage: { from: isoOrNull(coverage.from, "coverage.from"), to: isoOrNull(coverage.to, "coverage.to") },
    latestDataAt: isoOrNull(source.latestDataAt, "latestDataAt"),
    details,
    problems: strings(source.problems, "problems"),
  };
}

export function parseSourceSnapshot(value) {
  const source = record(value, "snapshot");
  version(source);
  const period = record(source.period, "period");
  if (!Array.isArray(source.series)) return fail("series", "an array");
  return {
    contractVersion: 1,
    revision: text(source.revision, "revision"),
    period: { from: iso(period.from, "period.from"), to: iso(period.to, "period.to") },
    generatedAt: iso(source.generatedAt, "generatedAt"),
    series: source.series.map((item, index) => series(item, `series[${index}]`)),
    rawRef: source.rawRef === null ? null : text(source.rawRef, "rawRef"),
    notes: strings(source.notes, "notes"),
  };
}
