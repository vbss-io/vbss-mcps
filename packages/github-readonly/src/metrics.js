import { fetchCommits, fetchIssues, fetchPulls, fetchWorkflowRuns } from "./github.js";
import { dayEndMs, dayOf, dayStartMs, errorClass, isPartialWindow, isoSeconds, median } from "./util.js";

const FAILURE_OUTCOMES = new Set(["failure", "timed_out", "startup_failure"]);
const FINISHED_OUTCOMES = new Set(["success", ...FAILURE_OUTCOMES]);
const MAX_WORKFLOWS = 50;

function countBy(runs) {
  const counts = {};
  for (const run of runs) counts[run.outcome] = (counts[run.outcome] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function medianSeconds(runs) {
  const durations = runs.filter((run) => FINISHED_OUTCOMES.has(run.outcome) && run.durationMs !== null).map((run) => run.durationMs);
  const value = median(durations);
  return value === null ? null : Math.round(value / 1000);
}

export function summarizeRuns(runs) {
  const failures = runs.filter((run) => FAILURE_OUTCOMES.has(run.outcome)).length;
  const successes = runs.filter((run) => run.outcome === "success").length;
  const names = [...new Set(runs.map((run) => run.name))].sort();
  const byWorkflow = names.slice(0, MAX_WORKFLOWS).map((name) => {
    const own = runs.filter((run) => run.name === name);
    return { name, runs: own.length, byConclusion: countBy(own), medianDurationSeconds: medianSeconds(own) };
  });
  return {
    runs: runs.length,
    failures,
    successes,
    successRate: successes + failures === 0 ? null : successes / (successes + failures),
    medianDurationSeconds: medianSeconds(runs),
    byConclusion: countBy(runs),
    byWorkflow,
    workflowsOmitted: Math.max(0, names.length - MAX_WORKFLOWS),
  };
}

export async function loadRunWindows(client, repo, windows, { today, timeZone }) {
  const loaded = [];
  for (const window of windows) {
    if (window.from > today) {
      loaded.push({ window, state: "future", runs: [], truncated: false, totalCount: null, error: null });
      continue;
    }
    try {
      const result = await fetchWorkflowRuns(client, repo, {
        createdFrom: isoSeconds(dayStartMs(window.from, timeZone)),
        createdTo: isoSeconds(dayEndMs(window.to, timeZone)),
      });
      loaded.push({ window, state: "ok", runs: result.runs, truncated: result.truncated, totalCount: result.totalCount, error: null });
    } catch (error) {
      loaded.push({ window, state: "error", runs: [], truncated: false, totalCount: null, error: errorClass(error, { permission: "actions" }) });
    }
  }
  return loaded;
}

export function runWindowCompleteness(entry, today) {
  if (entry.state !== "ok") return "unknown";
  return entry.truncated || isPartialWindow(entry.window, today) ? "partial" : "complete";
}

export function runCountCell(entry, summary, today) {
  if (entry.state !== "ok") return { value: null, completeness: "unknown" };
  if (entry.truncated && entry.totalCount !== null) {
    return { value: entry.totalCount, completeness: isPartialWindow(entry.window, today) ? "partial" : "complete" };
  }
  return { value: summary.runs, completeness: runWindowCompleteness(entry, today) };
}

async function guarded(task, permission) {
  try {
    return { ...(await task()), error: null };
  } catch (error) {
    return { events: [], skipped: 0, truncated: false, oldestMs: null, error: errorClass(error, { permission }) };
  }
}

export async function loadActivity(client, repo, range, { today, timeZone }) {
  if (range.from > today) {
    const future = { events: [], skipped: 0, truncated: false, oldestMs: null, error: null, future: true };
    return { commits: future, pulls: future, issues: future };
  }
  const end = range.to < today ? range.to : today;
  const sinceMs = dayStartMs(range.from, timeZone);
  const untilMs = dayEndMs(end, timeZone);
  const commits = await guarded(() => fetchCommits(client, repo, { sinceIso: isoSeconds(sinceMs), untilIso: isoSeconds(untilMs) }), "contents");
  const pulls = await guarded(() => fetchPulls(client, repo, { sinceMs }), "pull requests");
  const issues = await guarded(() => fetchIssues(client, repo, { sinceIso: isoSeconds(sinceMs) }), "issues");
  return { commits, pulls, issues };
}

export function activityCompleteness(loaded, window, { today, timeZone }) {
  if (loaded.future || loaded.error !== null || window.from > today) return "unknown";
  if (loaded.truncated && loaded.oldestMs !== null) {
    if (loaded.oldestMs > dayEndMs(window.to, timeZone)) return "unknown";
    if (loaded.oldestMs > dayStartMs(window.from, timeZone)) return "partial";
  }
  return isPartialWindow(window, today) ? "partial" : "complete";
}

export function countInWindow(events, pick, window, timeZone) {
  let count = 0;
  for (const event of events) {
    const ms = pick(event);
    if (ms === null || ms === undefined) continue;
    const day = dayOf(ms, timeZone);
    if (day >= window.from && day <= window.to) count += 1;
  }
  return count;
}

export function activityByWindow(activity, windows, { today, timeZone }) {
  return windows.map((window) => {
    const point = { window };
    const kinds = [
      ["commits", activity.commits, [["commits", (event) => event.ms]]],
      ["pulls", activity.pulls, [["prsOpened", (event) => event.createdMs], ["prsMerged", (event) => event.mergedMs]]],
      ["issues", activity.issues, [["issuesOpened", (event) => event.createdMs], ["issuesClosed", (event) => event.closedMs]]],
    ];
    for (const [, loaded, fields] of kinds) {
      const completeness = activityCompleteness(loaded, window, { today, timeZone });
      for (const [field, pick] of fields) {
        point[field] = completeness === "unknown" ? { value: null, completeness } : { value: countInWindow(loaded.events, pick, window, timeZone), completeness };
      }
    }
    return point;
  });
}
