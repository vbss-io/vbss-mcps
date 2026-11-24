import { createFakeAzure, fastPacing, NOW, ownerOrgs } from "./fake-azure.js";

const PERIOD = { from: "2026-08-01", to: "2026-11-18" };

function degradedOverride({ method, url, bodyText }) {
  const path = url.pathname.toLowerCase();
  if (method === "POST" && path.endsWith("/providers/microsoft.resourcegraph/resources") && bodyText.includes("advisorresources")) {
    return { status: 403, body: { error: { code: "AuthorizationFailed", message: "secret body text" } } };
  }
  if (url.hostname.endsWith(".vault.azure.net")) {
    return { status: 403, body: { error: { code: "Forbidden", message: "secret body text" } } };
  }
  return undefined;
}

export const SCENARIOS = {
  owner: {},
  degraded: { override: degradedOverride },
  richOk: { richOk: true },
};

export async function runScenarios(source, modules, makePacing) {
  const output = {};
  for (const [name, options] of Object.entries(SCENARIOS)) {
    const fake = createFakeAzure(options);
    const manager = fake.manager(ownerOrgs(), modules, { passFetch: false });
    const saved = globalThis.fetch;
    globalThis.fetch = fake.fetchImpl;
    try {
      const health = await source.collectSourceHealth(manager, NOW, fastPacing(makePacing));
      const snapshot = await source.collectSourceSnapshot(manager, PERIOD, NOW, fastPacing(makePacing));
      output[name] = { health, snapshot };
    } finally {
      globalThis.fetch = saved;
    }
  }
  return output;
}
