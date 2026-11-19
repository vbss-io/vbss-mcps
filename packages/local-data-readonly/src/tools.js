import { z } from "zod";
import { datasetsOf, loadDataset, openSource } from "./datasets.js";
import { collectSourceHealth, collectSourceSnapshot, parsePeriod, requireMapping } from "./source.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

function textResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function errorResult(message) {
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function findDataset(state, name) {
  const dataset = state.mapping.datasets.find((entry) => entry.name === name);
  if (!dataset) {
    const known = state.mapping.datasets.map((entry) => entry.name).join(", ");
    throw new Error(`unknown dataset "${name}". Known: ${known}`);
  }
  return dataset;
}

export async function listFiles(state, datasetName) {
  if (state.dir === null) throw new Error(`source is not ready: ${state.problems.join("; ")}`);
  let files = state.files.map((file) => ({ ...file, datasets: datasetsOf(state, file) }));
  if (datasetName !== undefined) {
    requireMapping(state);
    const dataset = findDataset(state, datasetName);
    files = files.filter((file) => file.datasets.includes(dataset.name));
  }
  return {
    directory: state.dir,
    fileCount: files.length,
    truncated: state.walkTruncated,
    files,
    rejected: state.rejected.map(({ path: entryPath, reason }) => ({ path: entryPath, reason })),
    foldersNotRead: [
      ...state.depthSkipped,
      ...state.linksNotFollowed.map((entry) => `${entry.path}: link not followed (target is read at its real path)`),
    ],
  };
}

export async function readRows(state, { dataset: datasetName, from, to, limit = DEFAULT_LIMIT }) {
  requireMapping(state);
  const dataset = findDataset(state, datasetName);
  const period = from === undefined && to === undefined ? null : parsePeriod(from ?? "1000-01-01", to ?? "9999-12-31", state.timeZone);
  const size = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
  const loaded = await loadDataset(state, dataset);
  const rows = period ? loaded.rows.filter((row) => row.date >= period.from && row.date <= period.to) : loaded.rows;
  return {
    dataset: dataset.name,
    metric: dataset.metric,
    unit: dataset.unit,
    rowCount: rows.length,
    returned: Math.min(rows.length, size),
    truncated: rows.length > size,
    skipped: loaded.skipped,
    problems: loaded.problems,
    rows: rows.slice(0, size),
  };
}

export function registerTools(server, { env = process.env, now = () => new Date() } = {}) {
  server.tool(
    "list_files",
    "Lists the files under LOCAL_DATA_DIR (relative path, size, modified time and the datasets whose glob matches each one). Paths that resolve outside the directory are reported as rejected, never read.",
    {
      dataset: z.string().optional().describe("Only files matched by this dataset"),
    },
    async ({ dataset }) => {
      try {
        return textResult(await listFiles(await openSource(env), dataset));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "read_rows",
    "Reads the normalized rows of a dataset (date as YYYY-MM-DD, numeric value, dimension values) after the mapping filters, ordered by date. Rows with an unreadable date or value are counted in skipped.",
    {
      dataset: z.string().describe("Dataset name from the mapping file"),
      from: z.string().optional().describe("First date to include (ISO, e.g., 2026-10-01)"),
      to: z.string().optional().describe("Last date to include (ISO, e.g., 2026-10-31)"),
      limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe("Maximum rows returned"),
    },
    async (args) => {
      try {
        return textResult(await readRows(await openSource(env), args));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: whether LOCAL_DATA_DIR and the mapping file are usable, whether every dataset matches files and every file has the mapped fields, files not covered by any dataset, and the data coverage.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(await openSource(env), now()));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly sums per dataset metric and dimensions for the period. The current month and months ending in the last 3 days are partial; months without data are null with unknown completeness, never 0.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(await openSource(env), { from, to }, now()));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );
}
