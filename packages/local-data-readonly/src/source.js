import { createHash } from "node:crypto";
import {
  DEFAULT_TIME_ZONE,
  MAX_DEPTH,
  couldMatchPath,
  dateInZone,
  datasetsOf,
  isDataFile,
  loadDataset,
  parseDateInput,
} from "./datasets.js";
import { OTHER_GROUP, inRange, shownPath } from "./safe.js";

export const CONTRACT_VERSION = 1;
const LAG_DAYS = 3;
const MAX_MONTHS = 240;
const MAX_LISTED_UNMAPPED = 20;
const MAX_LISTED_DEEP = 20;

export function requireMapping(state) {
  if (state.problems.length > 0 || state.mapping === null) {
    throw new Error(`source is not ready: ${state.problems.join("; ")}`);
  }
}

function monthKeyOf(date) {
  return date.slice(0, 7);
}

function monthWindows(from, to) {
  const windows = [];
  let year = Number(from.slice(0, 4));
  let month = Number(from.slice(5, 7));
  const lastKey = monthKeyOf(to);
  for (;;) {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    if (key > lastKey) break;
    const calendarEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    windows.push({ key, from: `${key}-01`, to: calendarEnd < to ? calendarEnd : to, calendarEnd });
    if (windows.length > MAX_MONTHS) throw new Error(`period spans more than ${MAX_MONTHS} months`);
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return windows;
}

function isPartial(window, today) {
  if (window.calendarEnd >= today) return true;
  const threshold = new Date(`${today}T00:00:00Z`);
  threshold.setUTCDate(threshold.getUTCDate() - LAG_DAYS);
  return window.to >= threshold.toISOString().slice(0, 10);
}

function round(value) {
  return Math.round(value * 1e6) / 1e6;
}

export function parsePeriod(from, to, timeZone = DEFAULT_TIME_ZONE) {
  const fromDate = parseDateInput(from, timeZone);
  const toDate = parseDateInput(to, timeZone);
  if (fromDate === null) throw new Error(`invalid from date: ${from}`);
  if (toDate === null) throw new Error(`invalid to date: ${to}`);
  if (fromDate > toDate) throw new Error("from must not be after to");
  return { from: fromDate, to: toDate };
}

function listingIssues(state) {
  const issues = state.rejected.map((entry) => `${shownPath(entry.path)}: ${entry.reason}`);
  if (state.walkTruncated) issues.push(`too many files, listing truncated`);
  state.depthSkipped.slice(0, MAX_LISTED_DEEP).forEach((folder) => {
    issues.push(`${shownPath(folder)}: folder not read, deeper than ${MAX_DEPTH} levels`);
  });
  if (state.depthSkipped.length > MAX_LISTED_DEEP) {
    issues.push(`${state.depthSkipped.length - MAX_LISTED_DEEP} more folders not read, deeper than ${MAX_DEPTH} levels`);
  }
  return issues;
}

function listingAffects(state, dataset) {
  if (state.walkTruncated) return true;
  return (
    state.rejected.some((entry) => couldMatchPath(dataset.files, entry.path, entry.directory)) ||
    state.depthSkipped.some((folder) => couldMatchPath(dataset.files, folder, true))
  );
}

function duplicateProblems(dataset, loaded) {
  return loaded.duplicates.map(
    (entry) => `dataset "${dataset.name}": possible duplicate export: ${shownPath(entry.path)} has the same content as ${shownPath(entry.sameAs)}`
  );
}

export async function collectSourceHealth(state, now = new Date()) {
  const problems = [...state.problems];
  const details = {
    dataDir: state.dir,
    configPath: state.configPath,
    fileCount: state.files.length,
    datasetCount: state.mapping === null ? 0 : state.mapping.datasets.length,
    timeZone: state.timeZone,
  };
  let coverageFrom = null;
  let coverageTo = null;

  if (state.mapping !== null) {
    for (const dataset of state.mapping.datasets) {
      const loaded = await loadDataset(state, dataset);
      details[`${dataset.name}.files`] = loaded.matched;
      details[`${dataset.name}.rows`] = loaded.rows.length;
      details[`${dataset.name}.skippedRows`] =
        loaded.skipped.invalidDate + loaded.skipped.invalidValue + loaded.skipped.malformed;
      details[`${dataset.name}.aliasedFiles`] = loaded.aliases.length;
      details[`${dataset.name}.possibleDuplicates`] = loaded.duplicates.length;
      if (loaded.matched === 0) {
        problems.push(`dataset "${dataset.name}": no files match "${dataset.files}"`);
      } else if (loaded.rows.length === 0) {
        problems.push(`dataset "${dataset.name}": no valid rows in the ${loaded.matched} matched files`);
      }
      loaded.problems.forEach((problem) => problems.push(`dataset "${dataset.name}": ${problem}`));
      duplicateProblems(dataset, loaded).forEach((problem) => problems.push(problem));
      if (loaded.rows.length > 0) {
        const first = loaded.rows[0].date;
        const last = loaded.rows[loaded.rows.length - 1].date;
        if (coverageFrom === null || first < coverageFrom) coverageFrom = first;
        if (coverageTo === null || last > coverageTo) coverageTo = last;
      }
    }
    const unmapped = state.files.filter((file) => isDataFile(file) && datasetsOf(state, file).length === 0);
    unmapped.slice(0, MAX_LISTED_UNMAPPED).forEach((file) => {
      problems.push(`file not covered by any dataset: ${shownPath(file.path)}`);
    });
    if (unmapped.length > MAX_LISTED_UNMAPPED) {
      problems.push(`${unmapped.length - MAX_LISTED_UNMAPPED} more files not covered by any dataset`);
    }
    details.unmappedFiles = unmapped.length;
  }

  listingIssues(state).forEach((issue) => problems.push(issue));
  details.rejectedPaths = state.rejected.length;
  details.unreadFolders = state.depthSkipped.length;

  return {
    contractVersion: CONTRACT_VERSION,
    ok: problems.length === 0,
    checkedAt: now.toISOString(),
    credential: { state: state.dir === null ? "unknown" : "valid", expiresAt: null },
    coverage: { from: coverageFrom, to: coverageTo },
    latestDataAt: coverageTo,
    details,
    problems,
  };
}

function seriesKey(series) {
  return `${series.metric}|${Object.entries(series.dimensions)
    .map(([name, value]) => `${name}=${value}`)
    .join("|")}`;
}

function compareSeries(a, b) {
  const keyA = seriesKey(a);
  const keyB = seriesKey(b);
  if (keyA < keyB) return -1;
  return keyA > keyB ? 1 : 0;
}

function pointsFor(windows, byMonth, today, incomplete) {
  return windows.map((window) => {
    const value = byMonth.get(window.key);
    if (value === undefined || !Number.isFinite(round(value))) {
      return { from: window.from, to: window.to, value: null, completeness: "unknown" };
    }
    return {
      from: window.from,
      to: window.to,
      value: round(value),
      completeness: incomplete.has(window.key) || isPartial(window, today) ? "partial" : "complete",
    };
  });
}

const EVERY_MONTH = "every month marked partial";

function noteLoss(notes, dataset, loaded) {
  const { skipped, incomplete } = loaded;
  const prefix = `dataset "${dataset.name}"`;
  if (skipped.invalidDate > 0) {
    notes.push(`${prefix}: ${skipped.invalidDate} rows skipped, date not in ${dataset.dateFormat}; ${EVERY_MONTH}`);
  }
  if (skipped.malformed > 0) {
    notes.push(`${prefix}: ${skipped.malformed} rows skipped, malformed (cell count differs from the header, or a JSON item is not an object); ${EVERY_MONTH}`);
  }
  if (skipped.invalidValue > 0) {
    const months = [...incomplete.months.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([month, count]) => `${month} (${count})`)
      .join(", ");
    notes.push(`${prefix}: ${skipped.invalidValue} rows skipped, value is not a number; months marked partial: ${months}`);
  }
  incomplete.reasons.forEach((reason) => notes.push(`${prefix}: ${reason}; ${EVERY_MONTH}`));
  loaded.aliases.forEach((entry) => {
    notes.push(`${prefix}: ${shownPath(entry.path)} is the same file as ${shownPath(entry.sameAs)} (link), counted once`);
  });
  duplicateProblems(dataset, loaded).forEach((note) => notes.push(note));
}

function settleMonths(months, tally) {
  const clean = new Map();
  for (const [month, value] of months) {
    if (inRange(value)) clean.set(month, value);
    else tally.unknown += 1;
  }
  return clean;
}

function partialMonths(loaded, windows, everyMonth) {
  if (everyMonth || loaded.incomplete.all) return new Set(windows.map((window) => window.key));
  return new Set(loaded.incomplete.months.keys());
}

function revisionOf(files, mapping, timeZone) {
  const unique = new Map();
  files.forEach((file) => unique.set(file.path, file.hash));
  const lines = [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([filePath, hash]) => `${filePath}\n${hash}`);
  return createHash("sha256")
    .update(`${lines.join("\n")}\nmapping\n${JSON.stringify(mapping)}\ntimezone\n${timeZone}`)
    .digest("hex");
}

export async function collectSourceSnapshot(state, { from, to }, now = new Date()) {
  requireMapping(state);
  const period = parsePeriod(from, to, state.timeZone);
  const windows = monthWindows(period.from, period.to);
  const firstMonthStart = windows[0].from;
  const today = dateInZone(now, state.timeZone);
  const series = [];
  const notes = [];
  const contributing = [];
  const issues = listingIssues(state);
  issues.forEach((issue) => notes.push(issue));


  for (const dataset of state.mapping.datasets) {
    const loaded = await loadDataset(state, dataset);
    for (const file of loaded.files) contributing.push(file);
    noteLoss(notes, dataset, loaded);
    const listingLoss = listingAffects(state, dataset);
    if (listingLoss) notes.push(`dataset "${dataset.name}": file listing is incomplete; ${EVERY_MONTH}`);
    const incomplete = partialMonths(loaded, windows, listingLoss);
    if (loaded.matched === 0) notes.push(`dataset "${dataset.name}": no files match "${dataset.files}"`);

    const groups = new Map();
    const tally = { folded: 0, unknown: 0 };
    for (const row of loaded.rows) {
      if (row.date < firstMonthStart || row.date > period.to) continue;
      const dimensions = {};
      let folded = false;
      for (const field of dataset.dimensions) {
        dimensions[field] = row.safeDimensions[field];
        if (dimensions[field] === OTHER_GROUP) folded = true;
      }
      if (folded) tally.folded += 1;
      const key = JSON.stringify(dataset.dimensions.map((field) => dimensions[field]));
      if (!groups.has(key)) groups.set(key, { dimensions, months: new Map() });
      const month = monthKeyOf(row.date);
      const months = groups.get(key).months;
      months.set(month, (months.get(month) ?? 0) + row.value);
    }
    if (tally.folded > 0) {
      notes.push(
        `dataset "${dataset.name}": ${tally.folded} rows had dimension values outside the allowed shape; folded into ${OTHER_GROUP}`
      );
    }
    for (const group of groups.values()) group.months = settleMonths(group.months, tally);
    if (tally.unknown > 0) {
      notes.push(`dataset "${dataset.name}": ${tally.unknown} totals were not finite or out of range and are unknown`);
    }
    if (groups.size === 0) {
      notes.push(`dataset "${dataset.name}": no rows in the period`);
      const dimensions = Object.fromEntries(dataset.dimensions.map((field) => [field, "*"]));
      series.push({
        metric: dataset.metric,
        unit: dataset.unit,
        dimensions,
        points: pointsFor(windows, new Map(), today, incomplete),
      });
      continue;
    }
    for (const group of groups.values()) {
      series.push({
        metric: dataset.metric,
        unit: dataset.unit,
        dimensions: group.dimensions,
        points: pointsFor(windows, group.months, today, incomplete),
      });
    }
  }
  series.sort(compareSeries);

  return {
    contractVersion: CONTRACT_VERSION,
    revision: revisionOf(contributing, state.mapping, state.timeZone),
    period,
    generatedAt: now.toISOString(),
    series,
    rawRef: null,
    notes,
  };
}
