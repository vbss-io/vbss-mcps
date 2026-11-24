import { parseMetricsDefinition } from "../src/metrics.js";

export const DATABASES = ["alpha", "beta-api", "gamma", "delta-core", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda"];
const PER_DATABASE = [5, 5, 7, 19, 6, 3, 2, 2, 2, 12, 6];
const TENANTS = ["t-one", "t-two", "t-three", "t-four", "t-five", "t-six"];
const PLAIN = { unit: "count", minGroupSize: 1 };
const KINDS = [
  { ...PLAIN },
  { ...PLAIN, dimensions: ["kind"] },
  { ...PLAIN, dimensions: ["kind", "channel"], valueExpr: "$amount", maxDistinct: 60 },
  { ...PLAIN, tenant: true },
  { ...PLAIN, tenant: true, dimensions: ["status"], maxDistinct: 100 },
  { unit: "credits", minGroupSize: 1, tenant: true, dimensions: ["meta.code"], valueExpr: "$delta" },
  { unit: "bytes", minGroupSize: 1, tenant: true, valueExpr: "$size" },
];

function build(index, database, slot) {
  const kind = KINDS[(index + slot) % KINDS.length];
  const { tenant, ...rest } = kind;
  const metric = {
    name: `metric_${index}`,
    database,
    collection: `coll_${slot}`,
    dateField: "createdAt",
    project: `proj-${index % 6}`,
    granularity: "month",
    ...rest,
  };
  if (tenant) {
    metric.allowMatch = ["tenantId"];
    metric.match = { tenantId: { $in: TENANTS.slice(0, 1 + (index % TENANTS.length)) } };
  }
  return metric;
}

export function realShapedMetrics() {
  const metrics = [];
  let index = 0;
  DATABASES.forEach((database, position) => {
    for (let slot = 0; slot < PER_DATABASE[position]; slot += 1) {
      metrics.push(build(index, database, slot));
      index += 1;
    }
  });
  return parseMetricsDefinition(JSON.stringify({ metrics }), "MONGO_DEMO_METRICS_FILE");
}

export function realShapedAllow() {
  return DATABASES.map((database) => `${database}.*`).join(",");
}

export function deterministicClient() {
  const state = { aggregates: 0, options: [] };
  const rowsFor = (name, pipeline) => {
    const seed = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) + pipeline.length;
    return ["2026-08", "2026-09", "2026-10"].map((period, step) => ({
      _id: { period, d0: step % 2 ? "x" : "y", d1: "z" },
      value: seed + step,
      count: 7 + step,
    }));
  };
  state.client = {
    db: () => ({
      collection: (name) => ({
        aggregate: (pipeline, options) => ({
          toArray: async () => {
            state.aggregates += 1;
            state.options.push(options);
            return rowsFor(name, pipeline);
          },
        }),
      }),
    }),
    close: async () => {},
  };
  return state;
}
