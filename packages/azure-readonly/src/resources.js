import { describeFailure, failureNote } from "./errors.js";
import { safeName, safeRegion } from "./safe.js";

const QUERIES = {
  vm: 'Resources | where type =~ "microsoft.compute/virtualmachines" | project id, name, location',
  ai: 'Resources | where type =~ "microsoft.cognitiveservices/accounts" | where kind in~ ("OpenAI", "AIServices") | project id, name, location',
};

function nameOfId(id) {
  return safeName(id.split("/").filter(Boolean).pop());
}

function subscriptionOfId(id) {
  const match = /^\/subscriptions\/([^/]+)/i.exec(id);
  return match ? match[1].toLowerCase() : null;
}

async function discover(ctx, kind) {
  const { resourceGraph } = ctx.clients;
  if (!resourceGraph) return [];
  const result = await ctx.memo(`discover|${ctx.subscriptionId}|${kind}`, () =>
    ctx.gate.retry(() =>
      resourceGraph.resources({
        subscriptions: [ctx.subscriptionId],
        query: QUERIES[kind],
        options: { top: 1000 },
      })
    )
  );
  return (result?.data ?? []).filter((row) => typeof row.id === "string" && row.id.startsWith("/subscriptions/"));
}

function configuredFor(ctx, kind) {
  return (kind === "vm" ? ctx.config.vms : ctx.config.aiResources) ?? [];
}

async function resolveAll(ctx, kind) {
  const configured = configuredFor(ctx, kind);
  const notes = [];
  const ids = configured.filter((entry) => entry.startsWith("/"));
  const names = configured.filter((entry) => !entry.startsWith("/"));
  let discovered = [];
  try {
    discovered = await discover(ctx, kind);
  } catch (error) {
    if (configured.length === 0 || names.length > 0) throw error;
  }
  const byId = new Map(discovered.map((row) => [row.id.toLowerCase(), row]));
  const resources = [];
  if (configured.length === 0) {
    for (const row of discovered) {
      resources.push({ id: row.id, name: row.name === undefined ? nameOfId(row.id) : safeName(row.name), location: safeRegion(row.location) });
    }
    return { resources, notes };
  }
  for (const id of ids) {
    if (subscriptionOfId(id) !== ctx.subscriptionId.toLowerCase()) continue;
    const row = byId.get(id.toLowerCase());
    resources.push({ id, name: row?.name === undefined ? nameOfId(id) : safeName(row.name), location: safeRegion(row?.location) });
  }
  for (const name of names) {
    const row = discovered.find((candidate) => String(candidate.name ?? "").toLowerCase() === name.toLowerCase());
    if (!row) {
      notes.push(`${ctx.label}: ${kind} "${name}" not found in the subscription`);
      continue;
    }
    resources.push({ id: row.id, name: safeName(row.name), location: safeRegion(row.location) });
  }
  return { resources, notes };
}

export async function resolveResources(ctx, kind) {
  const { resources, notes } = await resolveAll(ctx, kind);
  if (!ctx.only) return { resources, notes };
  const wanted = ctx.only.toLowerCase();
  return { resources: resources.filter((resource) => resource.name.toLowerCase() === wanted), notes };
}

export async function resolveOrNote(ctx, kind) {
  try {
    return await resolveResources(ctx, kind);
  } catch (error) {
    const failure = describeFailure(error, "resourceGraph", { resource: "resource graph" });
    return { resources: [], notes: [failureNote(ctx.label, `${kind} resource discovery`, failure)] };
  }
}
