import { z } from "zod";
import { VercelApiError } from "./client.js";
import { dayOfTimestamp } from "./util.js";

export const MAX_COUNT = Number.MAX_SAFE_INTEGER;
export const MAX_MS = 8.64e15;
export const MAX_USD = 1e15;

export function shapeError(resource) {
  return new VercelApiError(`unrecognized response shape (${resource})`, { status: 200 });
}

export function parseBody(schema, value, resource) {
  const result = schema.safeParse(value);
  if (!result.success) throw shapeError(resource);
  return result.data;
}

export function isValid(schema, value) {
  return schema.safeParse(value).success;
}

export const Count = z.number().finite().nonnegative().max(MAX_COUNT);
export const EpochMs = z.number().finite().nonnegative().max(MAX_MS);
export const IsoTimestamp = z.string().refine((value) => dayOfTimestamp(value) !== null);
const Usd = z.number().finite().min(-MAX_USD).max(MAX_USD);

export const AnyObject = z.object({}).passthrough();
export const PlanName = z.enum(["hobby", "pro", "enterprise"]);

export const DeploymentsPage = z.object({
  deployments: z.array(z.unknown()),
  pagination: z.object({ next: EpochMs.nullable().optional() }).nullable().optional(),
});

export const DeploymentRow = z
  .object({
    uid: z.unknown().optional(),
    id: z.unknown().optional(),
    created: EpochMs.optional(),
    createdAt: EpochMs.optional(),
    url: z.unknown().optional(),
    state: z.unknown().optional(),
    readyState: z.unknown().optional(),
    target: z.unknown().optional(),
    buildingAt: z.unknown().optional(),
    ready: z.unknown().optional(),
    errorCode: z.unknown().optional(),
    oomReport: z.unknown().optional(),
  })
  .refine((row) => row.createdAt !== undefined || row.created !== undefined);

export const VisitsPage = z.object({
  data: z.array(z.unknown()),
  query: z.object({ since: z.unknown().optional(), until: z.unknown().optional() }).nullable().optional(),
});

export const VisitsCount = z.object({ data: z.object({ pageviews: Count }) });

export const VisitRow = z.object({
  timestamp: IsoTimestamp,
  pageviews: z.unknown().optional(),
  visitors: z.unknown().optional(),
});

export const EventRow = z.object({ eventName: z.string(), count: Count });

export const ChargeRow = z
  .object({
    ChargePeriodStart: IsoTimestamp,
    BilledCost: Usd,
    EffectiveCost: Usd,
    ChargeCategory: z.string().optional(),
    ServiceName: z.unknown().optional(),
    SkuId: z.unknown().optional(),
    Tags: z.object({ ProjectId: z.string().optional(), ProjectName: z.string().optional() }).passthrough(),
  })
  .superRefine((row, context) => {
    const tagged = row.Tags.ProjectId !== undefined || row.Tags.ProjectName !== undefined;
    if (!tagged && Object.keys(row.Tags).length > 0) context.addIssue({ code: z.ZodIssueCode.custom, message: "unrecognized tags" });
    const credit = row.ChargeCategory === "Credit" || row.ChargeCategory === "Adjustment";
    if (!credit && (row.BilledCost < 0 || row.EffectiveCost < 0)) context.addIssue({ code: z.ZodIssueCode.custom, message: "negative cost" });
  });

export const DomainsPage = z.object({
  domains: z.array(z.unknown()),
  pagination: z.object({ next: z.unknown().optional() }).nullable().optional(),
});

export const DomainRow = z.object({
  name: z.string(),
  apexName: z.unknown().optional(),
  verified: z.unknown().optional(),
});

export const DomainConfig = z.object({
  misconfigured: z.boolean(),
  configuredBy: z.unknown().optional(),
});

export const RegistrarBody = z.object({ domain: z.object({ expiresAt: EpochMs.nullable() }) });

export const CertsPage = z.object({ certs: z.array(z.unknown()) });

export const CertRow = z.object({ cns: z.array(z.string()), expiresAt: EpochMs });

export const ObservabilityRow = z.object({
  timestamp: z.union([IsoTimestamp, z.number().finite().nonnegative().max(MAX_MS)]),
});
