import { EVENT_NAME_PATTERN, parseDimensionList } from "./breakdowns.js";
import { validateTimeZone } from "./dates.js";

export const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
export const DEFAULT_KEY_EVENTS_TOP = 10;
export const MAX_KEY_EVENTS_TOP = 50;
export const MAX_FUNNEL_STEPS = 10;

const PROPERTY_ID = /^\d{1,20}$/;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

function parseProperties(value) {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(
      "GA4_PROPERTIES is required: comma separated list of propertyId:project (e.g. 123456789:acme-site)"
    );
  }
  const properties = [];
  const ids = new Set();
  const projects = new Set();
  for (const entry of entries) {
    const separator = entry.indexOf(":");
    if (separator === -1) {
      throw new Error(`GA4_PROPERTIES entry "${entry}" must be propertyId:project`);
    }
    const id = entry.slice(0, separator).trim().replace(/^properties\//, "");
    const project = entry.slice(separator + 1).trim();
    if (!PROPERTY_ID.test(id)) {
      throw new Error(`GA4_PROPERTIES entry "${entry}" has an invalid numeric property id`);
    }
    if (!PROJECT_NAME.test(project)) {
      throw new Error(`GA4_PROPERTIES entry "${entry}" has an invalid project name`);
    }
    if (ids.has(id)) throw new Error(`GA4_PROPERTIES lists property ${id} more than once`);
    if (projects.has(project.toLowerCase())) {
      throw new Error(`GA4_PROPERTIES lists project "${project}" more than once`);
    }
    ids.add(id);
    projects.add(project.toLowerCase());
    properties.push({ id, project });
  }
  return properties;
}

function parseGranularity(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return "month";
  if (text !== "day" && text !== "month") {
    throw new Error(`GA4_SNAPSHOT_GRANULARITY must be "day" or "month", got "${text}"`);
  }
  return text;
}

function parseKeyEventsTop(value) {
  const text = String(value ?? "").trim();
  if (!text) return DEFAULT_KEY_EVENTS_TOP;
  const number = Number(text);
  if (!/^\d+$/.test(text) || number > MAX_KEY_EVENTS_TOP) {
    throw new Error(`GA4_KEY_EVENTS_TOP must be an integer from 0 to ${MAX_KEY_EVENTS_TOP}, got "${text}"`);
  }
  return number;
}

function parseFunnelEvents(value, properties) {
  const entries = String(value ?? "")
    .split(";")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const funnels = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const projectText = separator === -1 ? "*" : entry.slice(0, separator).trim();
    const listText = separator === -1 ? entry : entry.slice(separator + 1);
    let key = "*";
    if (projectText !== "*") {
      const property = properties.find((item) => item.project.toLowerCase() === projectText.toLowerCase());
      if (!property) {
        throw new Error(`GA4_FUNNEL_EVENTS names project "${projectText}", which is not declared in GA4_PROPERTIES`);
      }
      key = property.project;
    }
    if (funnels[key]) throw new Error(`GA4_FUNNEL_EVENTS defines the funnel for ${key === "*" ? "all properties" : `"${key}"`} more than once`);
    const steps = listText
      .split(",")
      .map((step) => step.trim())
      .filter(Boolean);
    if (steps.length === 0) throw new Error(`GA4_FUNNEL_EVENTS entry "${entry}" has no events`);
    if (steps.length > MAX_FUNNEL_STEPS) throw new Error(`GA4_FUNNEL_EVENTS allows at most ${MAX_FUNNEL_STEPS} events per funnel`);
    for (const step of steps) {
      if (!EVENT_NAME_PATTERN.test(step)) throw new Error(`GA4_FUNNEL_EVENTS event "${step}" is not a valid GA4 event name`);
    }
    if (new Set(steps).size !== steps.length) throw new Error(`GA4_FUNNEL_EVENTS entry "${entry}" repeats an event`);
    funnels[key] = steps;
  }
  return funnels;
}

export function loadConfig(env = process.env) {
  const credentialsPath = (env.GOOGLE_APPLICATION_CREDENTIALS ?? "").trim();
  if (!credentialsPath) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is required: path to a service account JSON file");
  }
  const properties = parseProperties(env.GA4_PROPERTIES);
  return {
    credentialsPath,
    properties,
    timezone: validateTimeZone(env.GA4_TIMEZONE),
    snapshotChannels: (env.GA4_SNAPSHOT_CHANNELS ?? "").trim().toLowerCase() === "true",
    snapshotGranularity: parseGranularity(env.GA4_SNAPSHOT_GRANULARITY),
    snapshotDimensions: parseDimensionList(env.GA4_SNAPSHOT_DIMENSIONS),
    keyEventsTop: parseKeyEventsTop(env.GA4_KEY_EVENTS_TOP),
    funnelEvents: parseFunnelEvents(env.GA4_FUNNEL_EVENTS, properties),
  };
}
