import { shownName } from "./safe.js";

export const FORMATS = ["csv", "json"];
export const DECIMALS = [".", ","];
export const DATE_FORMATS = ["YYYY-MM-DD", "DD/MM/YYYY", "ISO"];
export const DELIMITERS = [",", ";", "\t", "|"];
export const DEFAULT_CONFIG_NAME = "local-data.config.json";

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TOP_KEYS = new Set(["datasets"]);
const DATASET_KEYS = new Set([
  "name",
  "files",
  "format",
  "delimiter",
  "decimal",
  "dateField",
  "dateFormat",
  "valueField",
  "unit",
  "dimensions",
  "filters",
  "metric",
]);
const FILTER_KEYS = new Set(["field", "equals", "notEquals"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function checkUnknownKeys(value, allowed, where, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${where}: unknown field "${shownName(key)}"`);
  }
}

function checkBraces(files, where, errors) {
  let open = false;
  let problem = null;
  for (const ch of files) {
    if (ch === "{") {
      if (open) problem ??= "nested braces are not supported";
      open = true;
    } else if (ch === "}") {
      if (!open) problem ??= 'unmatched "}"';
      open = false;
    } else if (ch === "/" && open) {
      problem ??= 'an alternative inside braces cannot contain "/"';
    }
  }
  if (open) problem ??= 'unclosed "{"';
  if (problem !== null) errors.push(`${where}.files: ${problem}`);
}

function checkGlob(files, where, errors) {
  if (!isText(files)) {
    errors.push(`${where}.files: required, a glob relative to the data directory`);
    return;
  }
  if (files.includes("\\")) errors.push(`${where}.files: use forward slashes`);
  if (files.includes("\0")) errors.push(`${where}.files: invalid character`);
  if (files.startsWith("/") || /^[A-Za-z]:/.test(files)) {
    errors.push(`${where}.files: must be relative to the data directory`);
  }
  if (files.split("/").some((segment) => segment === "..")) {
    errors.push(`${where}.files: ".." is not allowed`);
  }
  checkBraces(files, where, errors);
}

function normalizeFilters(filters, where, errors) {
  if (filters === undefined) return [];
  if (!Array.isArray(filters)) {
    errors.push(`${where}.filters: must be an array`);
    return [];
  }
  const result = [];
  filters.forEach((filter, index) => {
    const at = `${where}.filters[${index}]`;
    if (!isPlainObject(filter)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    checkUnknownKeys(filter, FILTER_KEYS, at, errors);
    if (!isText(filter.field)) errors.push(`${at}.field: required`);
    const hasEquals = filter.equals !== undefined;
    const hasNotEquals = filter.notEquals !== undefined;
    if (hasEquals === hasNotEquals) {
      errors.push(`${at}: exactly one of equals or notEquals is required`);
      return;
    }
    const operator = hasEquals ? "equals" : "notEquals";
    const value = filter[operator];
    if (!["string", "number", "boolean"].includes(typeof value)) {
      errors.push(`${at}.${operator}: must be a string, number or boolean`);
      return;
    }
    if (isText(filter.field)) {
      result.push({ field: filter.field.trim(), operator, value: String(value).trim() });
    }
  });
  return result;
}

function normalizeDimensions(dimensions, where, errors) {
  if (dimensions === undefined) return [];
  if (!Array.isArray(dimensions) || !dimensions.every(isText)) {
    errors.push(`${where}.dimensions: must be an array of field names`);
    return [];
  }
  const names = dimensions.map((name) => name.trim());
  if (new Set(names).size !== names.length) errors.push(`${where}.dimensions: duplicated field`);
  return names;
}

function normalizeDataset(raw, index, errors) {
  const where = `datasets[${index}]`;
  if (!isPlainObject(raw)) {
    errors.push(`${where}: must be an object`);
    return null;
  }
  checkUnknownKeys(raw, DATASET_KEYS, where, errors);
  if (!isText(raw.name) || !NAME_PATTERN.test(raw.name.trim())) {
    errors.push(`${where}.name: required, letters, digits, dot, dash or underscore (max 64)`);
  }
  checkGlob(raw.files, where, errors);
  if (!FORMATS.includes(raw.format)) errors.push(`${where}.format: must be one of ${FORMATS.join(", ")}`);
  let delimiter = null;
  if (raw.delimiter !== undefined) {
    if (raw.format === "json") errors.push(`${where}.delimiter: only valid for csv`);
    else if (!DELIMITERS.includes(raw.delimiter)) {
      errors.push(`${where}.delimiter: must be one of ${DELIMITERS.map((d) => JSON.stringify(d)).join(", ")}`);
    } else delimiter = raw.delimiter;
  }
  const decimal = raw.decimal === undefined ? "." : raw.decimal;
  if (!DECIMALS.includes(decimal)) errors.push(`${where}.decimal: must be "." or ","`);
  for (const key of ["dateField", "valueField", "unit", "metric"]) {
    if (!isText(raw[key])) errors.push(`${where}.${key}: required`);
  }
  if (!DATE_FORMATS.includes(raw.dateFormat)) {
    errors.push(`${where}.dateFormat: must be one of ${DATE_FORMATS.join(", ")}`);
  }
  const dimensions = normalizeDimensions(raw.dimensions, where, errors);
  const filters = normalizeFilters(raw.filters, where, errors);
  const text = (value) => (isText(value) ? value.trim() : "");
  return {
    name: text(raw.name),
    files: text(raw.files),
    format: raw.format,
    delimiter,
    decimal,
    dateField: text(raw.dateField),
    dateFormat: raw.dateFormat,
    valueField: text(raw.valueField),
    unit: text(raw.unit),
    dimensions,
    filters,
    metric: text(raw.metric),
  };
}

function checkUnique(datasets, key, label, errors) {
  const seen = new Set();
  datasets.forEach((dataset, index) => {
    if (dataset === null || dataset[key] === "") return;
    if (seen.has(dataset[key])) errors.push(`datasets[${index}].${key}: duplicated ${label} "${shownName(dataset[key])}"`);
    seen.add(dataset[key]);
  });
}

export function validateMapping(raw) {
  const errors = [];
  if (!isPlainObject(raw)) return { mapping: null, errors: ["mapping must be a JSON object with a datasets array"] };
  checkUnknownKeys(raw, TOP_KEYS, "mapping", errors);
  if (!Array.isArray(raw.datasets) || raw.datasets.length === 0) {
    errors.push("datasets: required, a non-empty array");
    return { mapping: null, errors };
  }
  const entries = raw.datasets.map((entry, index) => normalizeDataset(entry, index, errors));
  const datasets = entries.filter(Boolean);
  checkUnique(entries, "name", "dataset name", errors);
  checkUnique(entries, "metric", "metric", errors);
  if (errors.length > 0) return { mapping: null, errors };
  return { mapping: { datasets }, errors: [] };
}
