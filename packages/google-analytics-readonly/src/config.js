import { validateTimeZone } from "./dates.js";

export const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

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

export function loadConfig(env = process.env) {
  const credentialsPath = (env.GOOGLE_APPLICATION_CREDENTIALS ?? "").trim();
  if (!credentialsPath) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is required: path to a service account JSON file");
  }
  return {
    credentialsPath,
    properties: parseProperties(env.GA4_PROPERTIES),
    timezone: validateTimeZone(env.GA4_TIMEZONE),
    snapshotChannels: (env.GA4_SNAPSHOT_CHANNELS ?? "").trim().toLowerCase() === "true",
  };
}
