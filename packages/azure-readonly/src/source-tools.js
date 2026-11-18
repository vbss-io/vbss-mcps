import { z } from "zod";
import { queryWithFallback, parseRange } from "./cost.js";
import { collectSourceHealth, collectSourceSnapshot } from "./source.js";
import { textResult, errorResult, truncatedResult } from "./util.js";

export function registerSourceTools(server, clientManager, { now = () => new Date() } = {}) {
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
    },
    async ({ organization, subscriptionId, from, to, granularity, groupBy, costType }) => {
      try {
        const clients = clientManager.getClients(organization);
        const declared = clientManager.getSubscriptionIds(organization);
        const target = subscriptionId ?? declared[0];
        if (!declared.includes(target)) {
          throw new Error(
            `Subscription "${target}" is not declared for organization "${organization}". Declared: ${declared.join(", ")}`
          );
        }
        const { fromDate, toDate } = parseRange(from, to);
        const result = await queryWithFallback(clients.costManagement, `subscriptions/${target}`, {
          costType,
          granularity,
          groupBy,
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
            ? { notes: [`Results truncated after ${result.pages} pages; narrow the period or grouping to see the rest.`] }
            : {}),
          rows: result.rows,
        });
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "source_health",
    "Source contract v1 health document: per organization and subscription, authentication status, subscription state, quotaId (offer type) and whether a minimal Cost Management query for the current month succeeded.",
    {},
    async () => {
      try {
        return textResult(await collectSourceHealth(clientManager, now()));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );

  server.tool(
    "source_snapshot",
    "Source contract v1 snapshot: monthly ActualCost per subscription and service for the period. The current month is partial; missing data is null with unknown completeness, never 0.",
    {
      from: z.string().describe("Start date (ISO, e.g., 2026-08-01)"),
      to: z.string().describe("End date (ISO, e.g., 2026-11-18)"),
    },
    async ({ from, to }) => {
      try {
        return textResult(await collectSourceSnapshot(clientManager, { from, to }, now()));
      } catch (error) {
        return errorResult(error.message);
      }
    }
  );
}
