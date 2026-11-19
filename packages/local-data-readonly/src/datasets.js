import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG_NAME, validateMapping } from "./config.js";
import { csvToRecords, stripBom } from "./csv.js";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 2000;
export const MAX_DEPTH = 8;
export const DEFAULT_TIME_ZONE = "UTC";
export const NO_DIMENSION = "(none)";
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const DATA_EXTENSIONS = new Set([".csv", ".json"]);

function messageOf(error) {
  return error?.message ? String(error.message) : String(error);
}

function normalizeCase(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function isInside(root, candidate) {
  const relative = path.relative(normalizeCase(root), normalizeCase(candidate));
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(`..${path.sep}`)) return false;
  return !path.isAbsolute(relative);
}

export async function resolveInside(realRoot, relativePath) {
  if (typeof relativePath !== "string" || relativePath === "" || relativePath.includes("\0")) {
    throw new Error("invalid path");
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw new Error(`path must be relative to the data directory: ${relativePath}`);
  }
  const joined = path.resolve(realRoot, relativePath);
  if (!isInside(realRoot, joined)) throw new Error(`path escapes the data directory: ${relativePath}`);
  const real = await realpath(joined);
  if (!isInside(realRoot, real)) throw new Error(`path escapes the data directory: ${relativePath}`);
  return real;
}

function escapeRegex(text) {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function braceGroup(glob, start) {
  const end = glob.indexOf("}", start);
  if (end === -1) return null;
  const body = glob.slice(start + 1, end);
  if (body.includes("{") || body.includes("/")) return null;
  return { alternatives: body.split(","), end };
}

function translateGlob(glob, insideBraces) {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (insideBraces) {
        while (glob[i + 1] === "*") i += 1;
        out += "[^/]*";
      } else if (glob[i + 1] === "*") {
        i += 1;
        if (glob[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "{" && !insideBraces) {
      const group = braceGroup(glob, i);
      if (group === null) {
        out += String.raw`\{`;
      } else {
        out += `(?:${group.alternatives.map((alternative) => translateGlob(alternative, true)).join("|")})`;
        i = group.end;
      }
    } else {
      out += escapeRegex(ch);
    }
  }
  return out;
}

export function globToRegExp(glob) {
  return new RegExp(`^${translateGlob(glob, false)}$`, "i");
}

async function walk(realRoot, excludeReal, state) {
  const visited = new Set([normalizeCase(realRoot)]);
  const visit = async (relative, depth) => {
    const entries = await readdir(path.join(realRoot, relative), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (state.files.length >= MAX_FILES) {
        state.walkTruncated = true;
        return;
      }
      const relativePath = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory() && SKIPPED_DIRECTORIES.has(entry.name)) continue;
      let real;
      try {
        real = await resolveInside(realRoot, relativePath);
      } catch (error) {
        const escaped = /escapes/.test(messageOf(error));
        state.rejected.push({
          path: relativePath,
          reason: escaped ? "resolves outside the data directory" : "cannot be resolved",
        });
        continue;
      }
      const info = await stat(real);
      if (info.isDirectory()) {
        const key = normalizeCase(real);
        if (visited.has(key)) continue;
        if (depth >= MAX_DEPTH) {
          state.depthSkipped.push(relativePath);
          continue;
        }
        visited.add(key);
        await visit(relativePath, depth + 1);
      } else if (info.isFile() && !(excludeReal && normalizeCase(real) === normalizeCase(excludeReal))) {
        state.files.push({ path: relativePath, bytes: info.size, modifiedAt: info.mtime.toISOString() });
      }
    }
  };
  await visit("", 0);
}

export async function openSource(env = process.env) {
  const state = {
    dir: null,
    configPath: null,
    mapping: null,
    problems: [],
    files: [],
    rejected: [],
    depthSkipped: [],
    walkTruncated: false,
    timeZone: DEFAULT_TIME_ZONE,
  };
  const zoneInput = typeof env.LOCAL_DATA_TIMEZONE === "string" ? env.LOCAL_DATA_TIMEZONE.trim() : "";
  if (zoneInput !== "") {
    if (isValidTimeZone(zoneInput)) state.timeZone = zoneInput;
    else state.problems.push(`LOCAL_DATA_TIMEZONE is not a valid IANA time zone: ${zoneInput}`);
  }
  const dirInput = typeof env.LOCAL_DATA_DIR === "string" ? env.LOCAL_DATA_DIR.trim() : "";
  if (dirInput === "") {
    state.problems.push("LOCAL_DATA_DIR is not set");
    return state;
  }
  let realRoot;
  try {
    realRoot = await realpath(path.resolve(dirInput));
    const info = await stat(realRoot);
    if (!info.isDirectory()) throw new Error("not a directory");
  } catch {
    state.problems.push(`LOCAL_DATA_DIR does not exist or is not a readable directory: ${dirInput}`);
    return state;
  }
  state.dir = realRoot;

  const explicit = typeof env.LOCAL_DATA_CONFIG === "string" && env.LOCAL_DATA_CONFIG.trim() !== "";
  state.configPath = explicit
    ? path.resolve(realRoot, env.LOCAL_DATA_CONFIG.trim())
    : path.join(realRoot, DEFAULT_CONFIG_NAME);
  let configReal = null;
  try {
    configReal = explicit ? await realpath(state.configPath) : await resolveInside(realRoot, DEFAULT_CONFIG_NAME);
  } catch (error) {
    const missing = error?.code === "ENOENT";
    state.problems.push(
      missing ? `mapping file not found: ${state.configPath}` : `mapping file rejected: ${messageOf(error)}`
    );
  }
  if (configReal !== null) {
    try {
      const parsed = JSON.parse(stripBom(await readFile(configReal, "utf8")));
      const { mapping, errors } = validateMapping(parsed);
      state.mapping = mapping;
      errors.forEach((error) => state.problems.push(`mapping: ${error}`));
    } catch (error) {
      state.problems.push(`mapping file is not valid JSON: ${messageOf(error)}`);
    }
  }

  try {
    await walk(realRoot, configReal, state);
  } catch (error) {
    state.problems.push(`cannot list the data directory: ${messageOf(error)}`);
  }
  return state;
}

export function matchFiles(state, dataset) {
  const matcher = globToRegExp(dataset.files);
  return state.files.filter((file) => matcher.test(file.path));
}

export function datasetsOf(state, file) {
  if (state.mapping === null) return [];
  return state.mapping.datasets.filter((dataset) => globToRegExp(dataset.files).test(file.path)).map((d) => d.name);
}

export function isDataFile(file) {
  return DATA_EXTENSIONS.has(path.extname(file.path).toLowerCase());
}

function validDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function formatDate(year, month, day) {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone) {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export function dateInZone(instant, timeZone = DEFAULT_TIME_ZONE) {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const pick = (type) => parts.find((part) => part.type === type).value;
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

export function parseDate(raw, format, timeZone = DEFAULT_TIME_ZONE) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (format === "YYYY-MM-DD") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
    if (!match || !validDate(+match[1], +match[2], +match[3])) return null;
    return text;
  }
  if (format === "DD/MM/YYYY") {
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
    if (!match || !validDate(+match[3], +match[2], +match[1])) return null;
    return formatDate(+match[3], +match[2], +match[1]);
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!match || !validDate(+match[1], +match[2], +match[3])) return null;
  if (match[5] === undefined) return text.slice(0, 10);
  const time = match[4].length === 5 ? `${match[4]}:00` : match[4];
  const offset = /^[+-]\d{4}$/.test(match[5]) ? `${match[5].slice(0, 3)}:${match[5].slice(3)}` : match[5];
  const instant = new Date(`${text.slice(0, 10)}T${time}${offset}`);
  return Number.isNaN(instant.getTime()) ? null : dateInZone(instant, timeZone);
}

export function parseDateInput(raw, timeZone = DEFAULT_TIME_ZONE) {
  return parseDate(raw, "ISO", timeZone);
}

const CURRENCY = String.raw`(?:R\$|US\$|\$|€)`;
const LEADING_TOKEN = new RegExp(String.raw`^(?:([+-])|(${CURRENCY}))`);
const TRAILING_TOKEN = new RegExp(String.raw`(?:(-)|(${CURRENCY}))$`);
const SPACE = String.raw`[ \u00a0\u2009\u202f]`;
const NUMBER_SHAPES = {
  ".": {
    grouped: new RegExp(String.raw`^\d{1,3}(?:(?:,\d{3})+|(?:${SPACE}\d{3})+)(\.\d+)?$`),
    plain: /^(\d+(\.\d*)?|\.\d+)$/,
  },
  ",": {
    grouped: new RegExp(String.raw`^\d{1,3}(?:(?:\.\d{3})+|(?:${SPACE}\d{3})+)(,\d+)?$`),
    plain: /^(\d+(,\d*)?|,\d+)$/,
  },
};

const THOUSANDS_SEPARATORS = {
  ".": new RegExp(`${SPACE}|[,]`, "g"),
  ",": new RegExp(`${SPACE}|[.]`, "g"),
};

function peelNumber(raw) {
  const found = { sign: null, currency: false, parenthesized: false };
  let text = raw.replace(/\u2212/g, "-").trim();
  for (;;) {
    const leading = LEADING_TOKEN.exec(text);
    const trailing = leading === null ? TRAILING_TOKEN.exec(text) : null;
    const token = leading ?? trailing;
    if (token !== null) {
      if (token[1] !== undefined) {
        if (found.sign !== null) return null;
        found.sign = token[1];
      } else {
        if (found.currency) return null;
        found.currency = true;
      }
      text = (leading === null ? text.slice(0, -token[0].length) : text.slice(token[0].length)).trim();
      continue;
    }
    const wrapped = /^\((.*)\)$/s.exec(text);
    if (wrapped === null) break;
    if (found.parenthesized) return null;
    found.parenthesized = true;
    text = wrapped[1].trim();
  }
  if (found.parenthesized && found.sign !== null) return null;
  return { text, negative: found.parenthesized || found.sign === "-" };
}

export function parseNumber(raw, decimal) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const peeled = peelNumber(raw);
  if (peeled === null) return null;
  const shapes = NUMBER_SHAPES[decimal];
  let { text } = peeled;
  if (shapes.grouped.test(text)) {
    text = text.replace(THOUSANDS_SEPARATORS[decimal], "");
    if (decimal === ",") text = text.replace(",", ".");
  } else if (shapes.plain.test(text)) {
    if (decimal === ",") text = text.replace(",", ".");
  } else {
    return null;
  }
  const value = Number(`${peeled.negative ? "-" : ""}${text}`);
  return Number.isFinite(value) ? value : null;
}

function decode(buffer) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return buffer.toString("latin1");
  }
}

function parseJsonRecords(text) {
  const parsed = JSON.parse(stripBom(text));
  if (!Array.isArray(parsed)) throw new Error("JSON file must contain an array of objects");
  const header = new Set();
  const records = [];
  parsed.forEach((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return;
    Object.keys(item).forEach((key) => header.add(key));
    records.push({ row: records.length + 1, values: item });
  });
  return { header: [...header], records, malformed: 0 };
}

function textOf(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function passesFilters(dataset, values) {
  return dataset.filters.every((filter) => {
    const matches = textOf(values[filter.field]) === filter.value;
    return filter.operator === "equals" ? matches : !matches;
  });
}

function requiredFields(dataset) {
  return [
    ...new Set([
      dataset.dateField,
      dataset.valueField,
      ...dataset.dimensions,
      ...dataset.filters.map((filter) => filter.field),
    ]),
  ];
}

function collectRows(dataset, filePath, parsed, result, timeZone) {
  const { skipped, incomplete } = result;
  for (const record of parsed.records) {
    if (!passesFilters(dataset, record.values)) continue;
    const date = parseDate(record.values[dataset.dateField], dataset.dateFormat, timeZone);
    if (date === null) {
      skipped.invalidDate += 1;
      incomplete.all = true;
      continue;
    }
    const value = parseNumber(record.values[dataset.valueField], dataset.decimal);
    if (value === null) {
      skipped.invalidValue += 1;
      const month = date.slice(0, 7);
      incomplete.months.set(month, (incomplete.months.get(month) ?? 0) + 1);
      continue;
    }
    const dimensions = {};
    for (const field of dataset.dimensions) dimensions[field] = textOf(record.values[field]) || NO_DIMENSION;
    result.rows.push({ file: filePath, row: record.row, date, value, dimensions });
  }
  if (parsed.malformed > 0) {
    skipped.malformed += parsed.malformed;
    incomplete.all = true;
  }
}

function newLoadResult(dataset) {
  return {
    name: dataset.name,
    files: [],
    rows: [],
    skipped: { invalidDate: 0, invalidValue: 0, malformed: 0 },
    incomplete: { all: false, reasons: [], months: new Map() },
    aliases: [],
    duplicates: [],
    problems: [],
    matched: 0,
  };
}

async function identityOf(state, file) {
  const real = await resolveInside(state.dir, file.path);
  const info = await stat(real, { bigint: true });
  return { real, key: info.ino === 0n ? null : `${info.dev}:${info.ino}` };
}

export async function loadDataset(state, dataset) {
  const result = newLoadResult(dataset);
  const timeZone = state.timeZone ?? DEFAULT_TIME_ZONE;
  const matched = matchFiles(state, dataset);
  result.matched = matched.length;
  const byReal = new Map();
  const byIdentity = new Map();
  const byHash = new Map();
  const lose = (problem) => {
    result.problems.push(problem);
    result.incomplete.all = true;
    result.incomplete.reasons.push(problem);
  };
  for (const file of matched) {
    if (file.bytes > MAX_FILE_BYTES) {
      lose(`${file.path}: larger than ${MAX_FILE_BYTES} bytes, skipped`);
      continue;
    }
    let buffer;
    try {
      const { real, key } = await identityOf(state, file);
      const realKey = normalizeCase(real);
      const original = byReal.get(realKey) ?? (key === null ? undefined : byIdentity.get(key));
      if (original !== undefined) {
        result.aliases.push({ path: file.path, sameAs: original });
        continue;
      }
      byReal.set(realKey, file.path);
      if (key !== null) byIdentity.set(key, file.path);
      buffer = await readFile(real);
    } catch (error) {
      lose(`${file.path}: cannot be read: ${messageOf(error)}`);
      continue;
    }
    const hash = createHash("sha256").update(buffer).digest("hex");
    result.files.push({ path: file.path, bytes: buffer.length, hash });
    const twin = byHash.get(hash);
    if (twin === undefined) byHash.set(hash, file.path);
    else result.duplicates.push({ path: file.path, sameAs: twin });
    let parsed;
    try {
      const text = decode(buffer);
      parsed = dataset.format === "json" ? parseJsonRecords(text) : csvToRecords(text, dataset.delimiter);
    } catch (error) {
      lose(`${file.path}: cannot be parsed: ${messageOf(error)}`);
      continue;
    }
    const missing = requiredFields(dataset).filter((field) => !parsed.header.includes(field));
    if (missing.length > 0) {
      lose(`${file.path}: missing field(s) ${missing.join(", ")}`);
      continue;
    }
    collectRows(dataset, file.path, parsed, result, timeZone);
  }
  result.rows.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.row - b.row;
  });
  return result;
}
