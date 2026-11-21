import { classifyError } from "./util.js";

const ADMIN_BASE = "https://analyticsadmin.googleapis.com/v1beta";
const ADMIN_PAGE_SIZE = 200;
const ADMIN_MAX_PAGES = 5;
const SAFE_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

function safeText(value) {
  return typeof value === "string" && SAFE_NAME.test(value) ? value : null;
}

function mapKeyEvent(item) {
  const eventName = safeText(item?.eventName);
  if (eventName === null) return null;
  return {
    eventName,
    countingMethod: safeText(item.countingMethod),
    createTime: typeof item.createTime === "string" ? item.createTime : null,
    custom: item.custom === true,
  };
}

function mapCustomDimension(item) {
  const parameterName = safeText(item?.parameterName);
  if (parameterName === null) return null;
  return { parameterName, scope: safeText(item.scope) };
}

function mapCustomMetric(item) {
  const parameterName = safeText(item?.parameterName);
  if (parameterName === null) return null;
  return { parameterName, scope: safeText(item.scope), measurementUnit: safeText(item.measurementUnit) };
}

const RESOURCES = {
  keyEvents: { path: "keyEvents", listKey: "keyEvents", map: mapKeyEvent },
  customDimensions: { path: "customDimensions", listKey: "customDimensions", map: mapCustomDimension },
  customMetrics: { path: "customMetrics", listKey: "customMetrics", map: mapCustomMetric },
};

export const ADMIN_RESOURCE_NAMES = Object.keys(RESOURCES);

export async function listAdminResource(client, propertyId, name, { pageSize = ADMIN_PAGE_SIZE, maxPages = ADMIN_MAX_PAGES } = {}) {
  const resource = RESOURCES[name];
  const items = [];
  let skipped = 0;
  let pageToken = null;
  try {
    for (let page = 0; page < maxPages; page++) {
      const query = new URLSearchParams({ pageSize: String(pageSize) });
      if (pageToken) query.set("pageToken", pageToken);
      const data = await client.request("GET", `${ADMIN_BASE}/properties/${propertyId}/${resource.path}?${query}`);
      for (const raw of data[resource.listKey] ?? []) {
        const mapped = resource.map(raw);
        if (mapped === null) skipped += 1;
        else items.push(mapped);
      }
      pageToken = typeof data.nextPageToken === "string" && data.nextPageToken ? data.nextPageToken : null;
      if (pageToken === null) break;
    }
  } catch (error) {
    return { available: false, error: classifyError(error, name, "analyticsadmin"), items: [], skipped: 0 };
  }
  return { available: true, error: null, items, skipped };
}

export async function probeAdminApi(client, propertyId) {
  const result = await listAdminResource(client, propertyId, "keyEvents", { pageSize: 1, maxPages: 1 });
  return { available: result.available, error: result.error };
}

export async function loadInstrumentation(client, property) {
  const sections = {};
  for (const name of ADMIN_RESOURCE_NAMES) {
    sections[name] = await listAdminResource(client, property.id, name);
  }
  return {
    property: { id: property.id, project: property.project },
    adminApiAvailable: ADMIN_RESOURCE_NAMES.some((name) => sections[name].available),
    ...sections,
  };
}
