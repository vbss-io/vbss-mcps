import { z } from "zod";
import { InputError } from "./errors.js";
import { loadSettings } from "./config.js";
import { registerFeatureTools } from "./feature-tools.js";
import { queryWithFallback, parseRange, truncationNote } from "./cost.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { textResult, failureResult, truncatedResult } from "./util.js";

export function registerSourceTools(server, clientManager, { now = () => new Date(), settings = loadSettings() } = {}) {
  server.tool(
    "get_cost_breakdown",
    "Detailed Azure Cost Management breakdown for a period with arbitrary grouping and cost type. Tries PreTaxCost, CostUSD, Cost and CostInBillingCurrency and falls back to PreTaxCost when the offer does not support the richer columns; the output lists which columns were returned and which were not available.",
    {
      organization: z
        .string()
        .describe("Organization identifier (use list_organizations to see available ones)"),
      subscriptionId: z
        .string()
        .optional()
        .describe("Subscription id declared for the organization (default: the organization's main subscription)"),
      from: z.string().describe("Start date (ISO, e.g., 2026-10-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-10-31)"),
      granularity: z
        .enum(["Daily", "Monthly", "None"])
        .default("None")
        .describe("Data granularity"),
      groupBy: z
        .array(z.string())
        .optional()
        .describe("Dimensions to group by (e.g., ServiceName, MeterCategory, Meter, ResourceId, ResourceGroupName, ChargeType, PricingModel). The API accepts at most 2."),
      costType: z
        .enum(["ActualCost", "AmortizedCost", "Usage"])
        .default("ActualCost")
        .describe("Cost type"),
      groupByTag: z
        .string()
        .optional()
        .describe("Tag key to group by in addition to the dimensions (e.g., project). Rows without the tag come back with an empty TagValue. Counts toward the API limit of 2 groupings."),
    },
    async ({ organization, subscriptionId, from, to, granularity, groupBy, costType, groupByTag }) => {
      try {
        const clients = clientManager.getClients(organization);
        const declared = clientManager.getSubscriptionIds(organization);
        const target = subscriptionId ?? declared[0];
        if (!declared.includes(target)) {
          throw new InputError(
            `Subscription "${target}" is not declared for organization "${organization}". Declared: ${declared.join(", ")}`
          );
        }
        const { fromDate, toDate } = parseRange(from, to);
        const groupings = [...(groupBy ?? []), ...(groupByTag ? [{ type: "TagKey", name: groupByTag }] : [])];
        if (groupings.length > 2) {
          throw new InputError("The Cost Management API accepts at most 2 groupings, tag included");
        }
        const result = await queryWithFallback(clients.costManagement, `subscriptions/${target}`, {
          costType,
          granularity,
          groupBy: groupings.length > 0 ? groupings : groupBy,
          fromDate,
          toDate,
        });
        return truncatedResult({
          organization,
          subscriptionId: target,
          currency: result.currency,
          query: result.query,
          fellBack: result.fellBack,
          requestedColumns: result.requestedColumns,
          returnedColumns: result.returnedColumns,
          notAvailable: result.notAvailable,
          columns: result.columns,
          rowCount: result.rows.length,
          pages: result.pages,
          truncated: result.truncated,
          ...(result.truncated
            ? { truncationReason: result.truncationReason, notes: [truncationNote(result)] }
            : {}),
          rows: result.rows,
        });
      } catch (error) {
        return failureResult(error, "cost", "cost management");
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: per organization and subscription, authentication status, subscription state, quotaId (offer type) and whether a minimal Cost Management query for the current month succeeded. Also reports per feature (forecast, budgets, metrics, advisor, resourceHealth, quotas, keyvault) available, unavailable with the error class and the missing role, or off when not configured.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(clientManager, now(), settings));
      } catch (error) {
        return failureResult(error, "subscription", "subscription");
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly ActualCost per subscription and service for the period. The current month is partial; missing data is null with unknown completeness, never 0. Also emits cost by tag, month-end forecast, cost budgets (budget, spent, forecast, used and forecast percent), credit estimates, Key Vault secret expiry, AI and VM metrics, Advisor, Resource Health and quota series for the features that are configured and permitted.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(clientManager, { from, to }, now(), settings));
      } catch (error) {
        return failureResult(error, "cost", "cost management");
      }
    }
  );

  registerFeatureTools(server, clientManager, { now, settings });
}
