import { createHash } from "node:crypto";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_CONFIG_NAME, validateMapping } from "./config.js";
import { csvToRecords, stripBom } from "./csv.js";
import { OTHER_GROUP, OwnError, REAL_OTHER, errorClass, inRange, safeDimensionText, shownPath } from "./safe.js";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 2000;
export const MAX_DEPTH = 8;
export const DEFAULT_TIME_ZONE = "UTC";
export const NO_DIMENSION = "(none)";
const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const DATA_EXTENSIONS = new Set([".csv", ".json"]);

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
    throw new OwnError("invalid path");
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:/.test(relativePath)) {
    throw new OwnError(`path must be relative to the data directory: ${shownPath(relativePath)}`);
  }
  const joined = path.resolve(realRoot, relativePath);
  if (!isInside(realRoot, joined)) throw new OwnError(`path escapes the data directory: ${shownPath(relativePath)}`);
  const real = await realpath(joined);
  if (!isInside(realRoot, real)) throw new OwnError(`path escapes the data directory: ${shownPath(relativePath)}`);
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

function canonicalRelative(realRoot, real) {
  return path.relative(realRoot, real).split(path.sep).join("/");
}

async function directoryFlag(real) {
  try {
    return (await stat(real)).isDirectory();
  } catch {
    return undefined;
  }
}

async function walk(realRoot, excludeReal, state) {
  const seen = new Set();
  const reject = (relativePath, reason, directory) => {
    const entry = { path: relativePath, reason };
    if (directory !== undefined) entry.directory = directory;
    state.rejected.push(entry);
  };
  const addFile = (canonical, info, real) => {
    const key = normalizeCase(canonical);
    if (seen.has(key)) return;
    if (excludeReal && normalizeCase(real) === normalizeCase(excludeReal)) return;
    seen.add(key);
    state.files.push({ path: canonical, bytes: info.size, modifiedAt: info.mtime.toISOString() });
  };
  const visitLink = async (relativePath) => {
    let real;
    try {
      real = await realpath(path.join(realRoot, relativePath));
    } catch {
      reject(relativePath, "cannot be resolved");
      return;
    }
    if (!isInside(realRoot, real)) {
      reject(relativePath, "resolves outside the data directory", await directoryFlag(real));
      return;
    }
    let info;
    try {
      info = await stat(real);
    } catch {
      reject(relativePath, "cannot be resolved");
      return;
    }
    const canonical = canonicalRelative(realRoot, real);
    const segments = canonical === "" ? [] : canonical.split("/");
    if (info.isDirectory()) {
      if (segments.some((segment) => SKIPPED_DIRECTORIES.has(segment))) return;
      state.linksNotFollowed.push({ path: relativePath });
    } else if (info.isFile()) {
      if (segments.slice(0, -1).some((segment) => SKIPPED_DIRECTORIES.has(segment))) return;
      if (segments.length - 1 > MAX_DEPTH) {
        const folder = segments.slice(0, -1).join("/");
        if (!state.depthSkipped.includes(folder)) state.depthSkipped.push(folder);
        return;
      }
      addFile(canonical, info, real);
    }
  };
  const visit = async (relative, depth) => {
    const entries = await readdir(path.join(realRoot, relative), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (state.files.length >= MAX_FILES) {
        state.walkTruncated = true;
        return;
      }
      const relativePath = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        await visitLink(relativePath);
      } else if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
        if (depth >= MAX_DEPTH) {
          state.depthSkipped.push(relativePath);
          continue;
        }
        await visit(relativePath, depth + 1);
      } else if (entry.isFile()) {
        const real = path.join(realRoot, relativePath);
        try {
          addFile(relativePath, await stat(real), real);
        } catch {
          reject(relativePath, "cannot be resolved");
        }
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
    linksNotFollowed: [],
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
      missing ? `mapping file not found: ${state.configPath}` : `mapping file rejected: ${errorClass(error)}`
    );
  }
  if (configReal !== null) {
    try {
      const parsed = JSON.parse(stripBom(await readFile(configReal, "utf8")));
      const { mapping, errors } = validateMapping(parsed);
      state.mapping = mapping;
      errors.forEach((error) => state.problems.push(`mapping: ${error}`));
    } catch (error) {
      state.problems.push(
        error instanceof SyntaxError ? "mapping file is not valid JSON" : `mapping file cannot be read: ${errorClass(error)}`
      );
    }
  }

  try {
    await walk(realRoot, configReal, state);
  } catch (error) {
    state.problems.push(`cannot list the data directory: ${errorClass(error)}`);
  }
  return state;
}

export function matchFiles(state, dataset) {
  const matcher = globToRegExp(dataset.files);
  return state.files.filter((file) => matcher.test(file.path));
}

export function couldMatchPath(glob, relativePath, isDirectory) {
  if (isDirectory === false) return globToRegExp(glob).test(relativePath);
  const globSegments = glob.split("/");
  const pathSegments = relativePath.split("/");
  for (let index = 0; index < globSegments.length; index += 1) {
    const segment = globSegments[index];
    if (segment.includes("**") || index >= pathSegments.length) return true;
    if (!globToRegExp(segment).test(pathSegments[index])) return false;
  }
  return pathSegments.length <= globSegments.length;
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
  const date = parseDateShape(raw, format, timeZone);
  if (date === null) return null;
  const year = Number(date.slice(0, 4));
  return year >= MIN_YEAR && year <= MAX_YEAR ? date : null;
}

function parseDateShape(raw, format, timeZone) {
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
  const match =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!match || !validDate(+match[1], +match[2], +match[3])) return null;
  if (match[4] !== undefined && (+match[4] > 23 || +match[5] > 59 || +(match[6] ?? 0) > 59)) return null;
  if (match[8] === undefined) return text.slice(0, 10);
  const time = `${match[4]}:${match[5]}:${match[6] ?? "00"}${match[7] ?? ""}`;
  const offset = /^[+-]\d{4}$/.test(match[8]) ? `${match[8].slice(0, 3)}:${match[8].slice(3)}` : match[8];
  const instant = new Date(`${text.slice(0, 10)}T${time}${offset}`);
  return Number.isNaN(instant.getTime()) ? null : dateInZone(instant, timeZone);
}

export function parseDateInput(raw, timeZone = DEFAULT_TIME_ZONE) {
  return parseDateShape(raw, "ISO", timeZone);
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
  if (!Array.isArray(parsed)) throw new OwnError("JSON file must contain an array of objects");
  const header = new Set();
  const records = [];
  let malformed = 0;
  parsed.forEach((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      malformed += 1;
      return;
    }
    Object.keys(item).forEach((key) => header.add(key));
    records.push({ row: index + 1, values: item });
  });
  return { header: [...header], records, malformed };
}

function textOf(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function foldDimension(raw) {
  if (raw === undefined || raw === null) return NO_DIMENSION;
  const value = typeof raw === "string" ? raw.trim() : raw;
  if (value === "") return NO_DIMENSION;
  if (value === OTHER_GROUP) return REAL_OTHER;
  return safeDimensionText(value) ?? OTHER_GROUP;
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
    if (value === null || !inRange(value)) {
      skipped.invalidValue += 1;
      const month = date.slice(0, 7);
      incomplete.months.set(month, (incomplete.months.get(month) ?? 0) + 1);
      continue;
    }
    const dimensions = {};
    const safeDimensions = {};
    for (const field of dataset.dimensions) {
      dimensions[field] = textOf(record.values[field]) || NO_DIMENSION;
      safeDimensions[field] = foldDimension(record.values[field]);
    }
    const row = { file: filePath, row: record.row, date, value, dimensions };
    Object.defineProperty(row, "safeDimensions", { value: safeDimensions, enumerable: false });
    result.rows.push(row);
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
  const byIdentity = new Map();
  const byHash = new Map();
  const lose = (problem) => {
    result.problems.push(problem);
    result.incomplete.all = true;
    result.incomplete.reasons.push(problem);
  };
  for (const file of matched) {
    if (file.bytes > MAX_FILE_BYTES) {
      lose(`${shownPath(file.path)}: larger than ${MAX_FILE_BYTES} bytes, skipped`);
      continue;
    }
    let buffer;
    try {
      const { real, key } = await identityOf(state, file);
      const original = key === null ? undefined : byIdentity.get(key);
      if (original !== undefined) {
        result.aliases.push({ path: file.path, sameAs: original });
        continue;
      }
      if (key !== null) byIdentity.set(key, file.path);
      buffer = await readFile(real);
    } catch (error) {
      lose(`${shownPath(file.path)}: cannot be read: ${errorClass(error)}`);
      continue;
    }
    const hash = createHash("sha256").update(buffer).digest("hex");
    result.files.push({ path: file.path, bytes: buffer.length, hash });
    let parsed;
    try {
      const text = decode(buffer);
      parsed = dataset.format === "json" ? parseJsonRecords(text) : csvToRecords(text, dataset.delimiter);
    } catch (error) {
      lose(`${shownPath(file.path)}: cannot be parsed: ${errorClass(error)}`);
      continue;
    }
    if (parsed.records.length + parsed.malformed > 0) {
      const twin = byHash.get(hash);
      if (twin === undefined) byHash.set(hash, file.path);
      else result.duplicates.push({ path: file.path, sameAs: twin });
    }
    const missing = requiredFields(dataset).filter((field) => !parsed.header.includes(field));
    if (missing.length > 0) {
      lose(`${shownPath(file.path)}: missing field(s) ${missing.join(", ")}`);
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
