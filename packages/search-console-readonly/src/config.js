export const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

const SITE_URL = /^(https?:\/\/\S+|sc-domain:[A-Za-z0-9.-]+)$/;
const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/;

export function normalizeSiteUrl(value) {
  const text = String(value ?? "").trim();
  if (text.startsWith("sc-domain:") || text.endsWith("/")) return text;
  return `${text}/`;
}

function parseSites(value) {
  const entries = (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error(
      "GSC_SITES is required: comma separated list of siteUrl|project (e.g. https://www.acme.test/|acme-site or sc-domain:acme.test|acme-site)"
    );
  }
  const sites = [];
  const urls = new Set();
  const projects = new Set();
  for (const entry of entries) {
    const separator = entry.lastIndexOf("|");
    if (separator === -1) {
      throw new Error(`GSC_SITES entry "${entry}" must be siteUrl|project`);
    }
    const rawSiteUrl = entry.slice(0, separator).trim();
    const project = entry.slice(separator + 1).trim();
    if (!SITE_URL.test(rawSiteUrl)) {
      throw new Error(`GSC_SITES entry "${entry}" has an invalid siteUrl (use https://host/ or sc-domain:host)`);
    }
    if (!PROJECT_NAME.test(project)) {
      throw new Error(`GSC_SITES entry "${entry}" has an invalid project name`);
    }
    const siteUrl = normalizeSiteUrl(rawSiteUrl);
    if (urls.has(siteUrl)) throw new Error(`GSC_SITES lists site ${siteUrl} more than once`);
    if (projects.has(project.toLowerCase())) {
      throw new Error(`GSC_SITES lists project "${project}" more than once`);
    }
    urls.add(siteUrl);
    projects.add(project.toLowerCase());
    sites.push({ siteUrl, project });
  }
  return sites;
}

export function loadConfig(env = process.env) {
  const credentialsPath = (env.GOOGLE_APPLICATION_CREDENTIALS ?? "").trim();
  if (!credentialsPath) {
    throw new Error("GOOGLE_APPLICATION_CREDENTIALS is required: path to a service account JSON file");
  }
  return {
    credentialsPath,
    sites: parseSites(env.GSC_SITES),
  };
}
