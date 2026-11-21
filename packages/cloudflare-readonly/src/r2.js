import { CloudflareApiError } from "./client.js";
import { projectForBucket } from "./config.js";
import { addDays, classifyError, dailyPoints, eachDay, monthWindows, sumNullable } from "./util.js";
import { bucketName, countOf, dayOfInstant, isBadNumber } from "./validate.js";

export const R2_PRICING = {
  source: "https://developers.cloudflare.com/r2/pricing/",
  checkedAt: "2026-11-20",
  storageClass: "Standard",
  storageUsdPerGbMonth: 0.015,
  storageFreeGbMonth: 10,
  classAUsdPerMillion: 4.5,
  classAFreeOperations: 1000000,
  classBUsdPerMillion: 0.36,
  classBFreeOperations: 10000000,
  egressUsdPerGb: 0,
  bytesPerGb: 1000000000,
};

export const CLASS_A_ACTIONS = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "ListObjectsV2",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);

export const CLASS_B_ACTIONS = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

export const FREE_ACTIONS = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);

export const R2_ROW_LIMIT = 10000;
const ROW_LIMIT = R2_ROW_LIMIT;

const DATASETS = {
  storage: `query R2Storage($accountTag: string, $from: Time, $to: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      rows: r2StorageAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { datetime_geq: $from, datetime_lt: $to }) {
        dimensions { datetime bucketName }
        max { payloadSize metadataSize objectCount }
      }
    }
  }
}`,
  operations: `query R2Operations($accountTag: string, $from: Time, $to: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      rows: r2OperationsAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { datetime_geq: $from, datetime_lt: $to }) {
        dimensions { datetime bucketName actionType }
        sum { requests }
      }
    }
  }
}`,
  bandwidth: `query R2Bandwidth($accountTag: string, $from: Time, $to: Time) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      rows: r2BandwidthUsageAdaptiveGroups(limit: ${ROW_LIMIT}, filter: { datetime_geq: $from, datetime_lt: $to }) {
        dimensions { datetime bucketName }
        sum { bytesUpload bytesDownload }
      }
    }
  }
}`,
};

export const R2_DATASETS = Object.keys(DATASETS);

export async function fetchR2Rows(client, accountId, dataset, from, to) {
  const data = await client.graphql(DATASETS[dataset], {
    accountTag: accountId,
    from: `${from}T00:00:00Z`,
    to: `${addDays(to, 1)}T00:00:00Z`,
  });
  const account = data?.viewer?.accounts?.[0];
  if (!account) {
    throw new CloudflareApiError("account not returned by the analytics API", { status: 200, code: "not_returned" });
  }
  const rows = account.rows ?? [];
  return { rows, truncated: rows.length >= ROW_LIMIT };
}

async function fetchDataset(client, accountId, dataset, from, to) {
  const month = await fetchR2Rows(client, accountId, dataset, from, to);
  if (!month.truncated) return { rows: month.rows, truncatedDays: new Set() };
  const rows = [];
  const truncatedDays = new Set();
  for (const day of eachDay(from, to)) {
    const result = await fetchR2Rows(client, accountId, dataset, day, day);
    rows.push(...result.rows);
    if (result.truncated) truncatedDays.add(day);
  }
  return { rows, truncatedDays };
}

function hasPositive(value, key) {
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([name, child]) =>
    name === key && Number.isFinite(child) ? child > 0 : hasPositive(child, key)
  );
}

export async function detectInfrequentAccess(client, accountId) {
  try {
    const result = await client.get(`/accounts/${encodeURIComponent(accountId)}/r2/metrics`);
    const ia = result?.infrequentAccess;
    return { detected: hasPositive(ia, "payloadSize") || hasPositive(ia, "objectCount"), problem: null };
  } catch (error) {
    return { detected: null, problem: classifyError(error, "r2 metrics") };
  }
}

export async function fetchR2(client, accountId, windows, today) {
  const months = new Map();
  for (const window of windows) {
    const month = { key: window.key, monthStart: window.monthStart, monthEnd: window.monthEnd, datasets: {} };
    months.set(window.key, month);
    const to = window.monthEnd < today ? window.monthEnd : today;
    for (const dataset of R2_DATASETS) {
      if (window.monthStart > today) {
        month.datasets[dataset] = { problem: null, rows: null, truncatedDays: new Set() };
        continue;
      }
      try {
        const fetched = await fetchDataset(client, accountId, dataset, window.monthStart, to);
        month.datasets[dataset] = { problem: null, ...fetched };
      } catch (error) {
        month.datasets[dataset] = { problem: classifyError(error, `r2 ${dataset}`), rows: null, truncatedDays: new Set() };
      }
    }
  }
  const ia = await detectInfrequentAccess(client, accountId);
  return { months, iaDetected: ia.detected, iaProblem: ia.problem };
}

function dayOf(row) {
  return dayOfInstant(row.dimensions?.datetime);
}

function bucketOf(row) {
  return bucketName(row.dimensions?.bucketName);
}


function maxNullable(current, value) {
  if (current === null || value === null) return null;
  return Math.max(current, value);
}

export function indexMonth(month) {
  const storage = new Map();
  const storageDays = new Set();
  const operations = new Map();
  const bandwidth = new Map();
  const unclassified = new Set();
  const buckets = new Set();
  let dropped = 0;
  let unreadable = 0;
  for (const row of month.datasets.storage.rows ?? []) {
    const day = dayOf(row);
    if (day === null) {
      dropped += 1;
      continue;
    }
    const bucket = bucketOf(row);
    buckets.add(bucket);
    storageDays.add(day);
    if ([row.max?.payloadSize, row.max?.objectCount].some(isBadNumber)) unreadable += 1;
    const key = `${bucket}|${day}`;
    const current = storage.get(key) ?? { payload: 0, objects: 0 };
    current.payload = maxNullable(current.payload, countOf(row.max?.payloadSize));
    current.objects = maxNullable(current.objects, countOf(row.max?.objectCount));
    storage.set(key, current);
  }
  for (const row of month.datasets.operations.rows ?? []) {
    const day = dayOf(row);
    if (day === null) {
      dropped += 1;
      continue;
    }
    const bucket = bucketOf(row);
    buckets.add(bucket);
    if (isBadNumber(row.sum?.requests)) unreadable += 1;
    const action = String(row.dimensions?.actionType ?? "");
    const requests = countOf(row.sum?.requests);
    const key = `${bucket}|${day}`;
    const current = operations.get(key) ?? { a: [], b: [] };
    if (CLASS_A_ACTIONS.has(action)) current.a.push(requests);
    else if (CLASS_B_ACTIONS.has(action)) current.b.push(requests);
    else if (!FREE_ACTIONS.has(action) && requests !== 0) unclassified.add(action);
    operations.set(key, current);
  }
  for (const row of month.datasets.bandwidth.rows ?? []) {
    const day = dayOf(row);
    if (day === null) {
      dropped += 1;
      continue;
    }
    const bucket = bucketOf(row);
    buckets.add(bucket);
    if ([row.sum?.bytesUpload, row.sum?.bytesDownload].some(isBadNumber)) unreadable += 1;
    const key = `${bucket}|${day}`;
    const current = bandwidth.get(key) ?? { up: [], down: [] };
    current.up.push(countOf(row.sum?.bytesUpload));
    current.down.push(countOf(row.sum?.bytesDownload));
    bandwidth.set(key, current);
  }
  return { storage, storageDays, operations, bandwidth, unclassified, buckets, dropped, unreadable };
}

function datasetState(month, dataset, index) {
  const state = month.datasets[dataset];
  if (state.problem !== null || state.rows === null) return "unknown";
  if (state.rows.length > 0) return "rows";
  return dataset !== "storage" && index.storageDays.size > 0 ? "empty-known" : "unknown";
}

export function bucketDay(indexes, bucket, day, kind) {
  const entry = indexes.get(day.slice(0, 7));
  if (entry === undefined) return null;
  const { month, index } = entry;
  const key = `${bucket}|${day}`;
  if (kind === "storage" || kind === "objects") {
    if (datasetState(month, "storage", index) !== "rows") return null;
    const row = index.storage.get(key);
    if (row === undefined) return null;
    return { value: kind === "storage" ? row.payload : row.objects, partial: month.datasets.storage.truncatedDays.has(day) };
  }
  if (kind === "classA" || kind === "classB") {
    if (datasetState(month, "operations", index) === "unknown") return null;
    const row = index.operations.get(key);
    if (row === undefined && month.datasets.operations.truncatedDays.has(day)) return null;
    const values = row === undefined ? [] : kind === "classA" ? row.a : row.b;
    return { value: sumNullable(values), partial: index.unclassified.size > 0 || month.datasets.operations.truncatedDays.has(day) };
  }
  if (datasetState(month, "bandwidth", index) === "unknown") return null;
  const row = index.bandwidth.get(key);
  if (row === undefined && month.datasets.bandwidth.truncatedDays.has(day)) return null;
  const values = row === undefined ? [] : kind === "downloaded" ? row.down : row.up;
  return { value: sumNullable(values), partial: month.datasets.bandwidth.truncatedDays.has(day) };
}

export const R2_DAILY_METRICS = [
  { metric: "r2_storage_bytes", unit: "bytes", kind: "storage" },
  { metric: "r2_objects", unit: "objects", kind: "objects" },
  { metric: "r2_class_a_ops", unit: "operations", kind: "classA" },
  { metric: "r2_class_b_ops", unit: "operations", kind: "classB" },
  { metric: "r2_bytes_downloaded", unit: "bytes", kind: "downloaded" },
  { metric: "r2_bytes_uploaded", unit: "bytes", kind: "uploaded" },
];

export function estimateMonth({ entry, today, iaDetected }) {
  const { month, index } = entry;
  if (month.monthStart > today) return null;
  let last = month.monthEnd < today ? month.monthEnd : today;
  if (last === today && !index.storageDays.has(today)) last = addDays(today, -1);
  if (last < month.monthStart) return null;
  const days = eachDay(month.monthStart, last);
  const daysInMonth = Number(month.monthEnd.slice(8, 10));
  const ready = datasetState(month, "storage", index) === "rows" && datasetState(month, "operations", index) !== "unknown";
  if (!ready || days.some((day) => !index.storageDays.has(day))) return null;
  const usages = new Map();
  let missingBucketDays = 0;
  for (const bucket of index.buckets) {
    missingBucketDays += days.filter((day) => !index.storage.has(`${bucket}|${day}`)).length;
    const bytes = sumNullable(days.map((day) => (index.storage.has(`${bucket}|${day}`) ? index.storage.get(`${bucket}|${day}`).payload : 0)));
    const classes = (name) => sumNullable(days.flatMap((day) => index.operations.get(`${bucket}|${day}`)?.[name] ?? []));
    usages.set(bucket, {
      gbMonth: bytes === null ? null : bytes / daysInMonth / R2_PRICING.bytesPerGb,
      a: classes("a"),
      b: classes("b"),
    });
  }
  const list = [...usages.values()];
  if (list.some((usage) => usage.gbMonth === null || usage.a === null || usage.b === null)) return null;
  const total = {
    gbMonth: sumNullable(list.map((usage) => usage.gbMonth)),
    a: sumNullable(list.map((usage) => usage.a)),
    b: sumNullable(list.map((usage) => usage.b)),
  };
  if (Object.values(total).some((value) => value === null)) return null;
  const cost = {
    storage: Math.max(0, total.gbMonth - R2_PRICING.storageFreeGbMonth) * R2_PRICING.storageUsdPerGbMonth,
    a: (Math.max(0, total.a - R2_PRICING.classAFreeOperations) / 1000000) * R2_PRICING.classAUsdPerMillion,
    b: (Math.max(0, total.b - R2_PRICING.classBFreeOperations) / 1000000) * R2_PRICING.classBUsdPerMillion,
  };
  const share = (part, whole) => (whole === 0 ? 0 : part / whole);
  const buckets = new Map();
  for (const [bucket, usage] of usages) {
    buckets.set(bucket, {
      gbMonth: usage.gbMonth,
      costUsd:
        cost.storage * share(usage.gbMonth, total.gbMonth) +
        cost.a * share(usage.a, total.a) +
        cost.b * share(usage.b, total.b),
    });
  }
  return {
    buckets,
    totalGbMonth: total.gbMonth,
    totalCostUsd: cost.storage + cost.a + cost.b,
    days: days.length,
    missingBucketDays,
    partial:
      month.monthEnd >= today ||
      iaDetected !== false ||
      missingBucketDays > 0 ||
      index.unclassified.size > 0 ||
      Object.values(month.datasets).some((state) => state.truncatedDays.size > 0),
  };
}

export function buildR2Series({ range, today, bucketConfig, r2 }) {
  const indexes = new Map([...r2.months].map(([key, month]) => [key, { month, index: indexMonth(month) }]));
  const buckets = new Set();
  const unclassified = new Set();
  let droppedRows = 0;
  let unreadableRows = 0;
  for (const { index } of indexes.values()) {
    for (const bucket of index.buckets) buckets.add(bucket);
    for (const name of index.unclassified) unclassified.add(name);
    droppedRows += index.dropped;
    unreadableRows += index.unreadable;
  }
  const hasProblem = [...r2.months.values()].some((month) => Object.values(month.datasets).some((state) => state.problem !== null));
  if (buckets.size === 0 && hasProblem) {
    for (const name of bucketConfig.length > 0 ? bucketConfig.map((item) => item.bucket) : ["unknown"]) buckets.add(name);
  }
  const estimates = new Map(
    [...indexes].map(([key, entry]) => [key, estimateMonth({ entry, today, iaDetected: r2.iaDetected })])
  );
  const months = monthWindows(range.from, range.to);
  const series = [];
  for (const bucket of [...buckets].sort()) {
    const dimensions = { project: projectForBucket(bucketConfig, bucket), bucket };
    for (const metric of R2_DAILY_METRICS) {
      series.push({
        metric: metric.metric,
        unit: metric.unit,
        dimensions,
        points: dailyPoints(range, { today }, (day) => bucketDay(indexes, bucket, day, metric.kind)),
      });
    }
    const monthly = (name, unit, read) => ({
      metric: name,
      unit,
      dimensions,
      points: months.map((window) => {
        const estimate = estimates.get(window.key);
        const value = estimate?.buckets.get(bucket);
        const point = { from: window.monthStart, to: window.monthEnd };
        if (value === undefined) return { ...point, value: null, completeness: "unknown" };
        return { ...point, value: read(value), completeness: estimate.partial ? "partial" : "complete" };
      }),
    });
    series.push(monthly("r2_storage_gb_month", "gb-month", (value) => value.gbMonth));
    series.push(monthly("r2_cost_estimate_usd", "usd", (value) => value.costUsd));
  }
  return { series, estimates, unclassifiedCount: unclassified.size, droppedRows, unreadableRows, buckets: [...buckets].sort() };
}
