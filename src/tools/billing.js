import { z } from "zod";

import { unwrap } from "../core/client.js";
import { asArray, compact, parseTime, pick } from "../core/util.js";
import { defineTool } from "./define.js";

/** Pricing responses are {success, data: {data: [...]}} or {success, data: [...]}. */
function pricingData(body) {
  const data = body?.data ?? body;
  return data?.data && !Array.isArray(data) && Array.isArray(data.data) ? data.data : data;
}

const INVOICE_KEYS = ["id", "period", "invoice_type", "title", "status", "currency", "subtotal", "discount_amount", "credit_applied", "tax_amount", "total", "localCurrencyCode", "total_local_currency_amount", "issue_date", "due_date", "pdf_generated_at"];

const filterShape = {
  project: z.string().optional().describe("Only this project (name or ID)."),
  environment: z.string().optional().describe("Only this environment (name or ID); needs project or a default project.")
};

/** project/environment filters are opt-in here: billing is account-wide by default. */
async function scopeFilters(session, args) {
  if (!args.project && !args.environment) return {};
  const project = await session.project(args.project);
  const filters = { project_id: project.id };
  if (args.environment) filters.environment_id = (await session.environment(project, args.environment)).id;
  return filters;
}

async function nameLookup(session, groupBy) {
  const map = new Map();
  try {
    if (groupBy === "project") {
      for (const project of await session.listProjects()) map.set(project.id, project.name);
    } else if (groupBy === "environment") {
      for (const project of await session.listProjects()) {
        for (const env of await session.listEnvironments(project.id)) map.set(env.id, `${project.name}/${env.name}`);
      }
    }
  } catch {
    /* names are best effort */
  }
  return map;
}

export function register(server, options) {
  defineTool(server, options, {
    name: "list_invoices",
    title: "List invoices",
    description: "Lists the account's invoices, newest first.",
    input: {
      period: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("Billing month YYYY-MM."),
      type: z.enum(["usage", "adhoc"]).optional().describe("usage = monthly usage invoices, adhoc = one-off charges."),
      limit: z.number().int().min(1).max(100).optional().describe("Default 20."),
      offset: z.number().int().min(0).optional().describe("Invoices to skip, for paging (default 0).")
    },
    run: async (args, session) => {
      const body = await session.api.get("pricing/v1/invoices", {
        query: { account_id: (await session.requireAccountId()), period: args.period, type: args.type, limit: args.limit ?? 20, offset: args.offset }
      });
      const page = body?.data ?? body;
      return compact({ total: page?.total, offset: page?.offset, invoices: asArray(pricingData(body)).map((row) => pick(row, INVOICE_KEYS)) });
    }
  });

  defineTool(server, options, {
    name: "get_invoice",
    title: "Get invoice",
    description: "Shows an invoice: header, line items (one per app, tool or AI usage) and financial entries (discounts, credits).",
    input: { invoiceId: z.string().describe("Invoice ID (UUID) from list_invoices.") },
    run: async (args, session) => {
      const data = (await session.api.get(`pricing/v1/invoices/${encodeURIComponent(args.invoiceId)}`))?.data;
      return {
        header: pick(data?.header ?? data, INVOICE_KEYS),
        lines: asArray(data?.lines).map((line) =>
          pick(line, ["project_id", "environment_id", "deployment_id", "type", "description", "instance_type", "hours", "rate_instance_hour", "cost_instance", "storage_gb_hours", "cost_storage", "quantity", "unit_price", "total_cost"])
        ),
        financialEntries: data?.financial_entries
      };
    }
  });

  defineTool(server, options, {
    name: "get_invoice_pdf_url",
    title: "Invoice PDF link",
    description: "Returns a short-lived (about 5 minutes) download link for an invoice PDF.",
    input: { invoiceId: z.string().describe("Invoice ID (UUID).") },
    run: async (args, session) => {
      const body = await session.api.get(`pricing/v1/invoices/${encodeURIComponent(args.invoiceId)}/presign`, { query: { download: true } });
      const data = body?.data ?? body;
      return { url: data?.url, expiresInSeconds: data?.expires_in };
    }
  });

  defineTool(server, options, {
    name: "get_month_to_date_cost",
    title: "Month-to-date cost",
    description: "Usage and cost for the current billing cycle, grouped by project, environment or deployment.",
    input: { groupBy: z.enum(["project", "environment", "deployment"]).optional().describe("Default project."), ...filterShape },
    run: async (args, session) => {
      const groupBy = args.groupBy ?? "project";
      const body = await session.api.get("pricing/v1/costs/mtd", { query: { account_id: (await session.requireAccountId()), group_by: groupBy, ...(await scopeFilters(session, args)) } });
      const data = body?.data ?? body;
      const rows = asArray(data?.rows ?? data);
      const names = await nameLookup(session, groupBy);
      const total = rows.reduce((sum, row) => sum + (Number(row.total_cost) || 0), 0);
      return {
        groupBy: data?.group_by ?? groupBy,
        currency: rows[0]?.currency,
        total: Math.round(total * 10000) / 10000,
        note: rows.length && rows.every((row) => row.group_key === undefined)
          ? `The pricing service did not say which ${groupBy} each row belongs to. Use get_cost_explorer for costs per project, environment and app.`
          : undefined,
        rows: rows.map((row) => compact({ group: names.get(row.group_key) ?? row.group_key, ...pick(row, ["uptime_hours", "cost_instance", "storage_gb_hours", "cost_storage", "total_cost"]) }))
      };
    }
  });

  defineTool(server, options, {
    name: "get_cost_forecast",
    title: "Cost forecast",
    description: "Projected end-of-cycle cost from recent hourly run rates.",
    input: { groupBy: z.enum(["none", "project", "environment", "deployment"]).optional().describe("Default none."), ...filterShape },
    run: async (args, session) => {
      const body = await session.api.get("pricing/v1/costs/forecast", {
        query: { account_id: (await session.requireAccountId()), group_by: args.groupBy ?? "none", ...(await scopeFilters(session, args)) }
      });
      return body?.data ?? body;
    }
  });

  defineTool(server, options, {
    name: "get_cost_explorer",
    title: "Cost explorer",
    description: "Costs by service between two dates (default: the start of this month until now).",
    input: {
      from: z.string().optional().describe("Start, ISO-8601 or relative (e.g. 30d)."),
      to: z.string().optional().describe("End, ISO-8601 or relative (default now)."),
      ...filterShape
    },
    run: async (args, session) => {
      const now = new Date();
      const from = parseTime(args.from, "from") ?? new Date(now.getFullYear(), now.getMonth(), 1);
      const to = parseTime(args.to, "to") ?? now;
      const filters = await scopeFilters(session, args);
      const body = await session.api.get("pricing/v1/costs/costexplorer", {
        query: { accountId: (await session.requireAccountId()), from: from.toISOString(), to: to.toISOString(), projectId: filters.project_id, environmentId: filters.environment_id }
      });
      return { from: from.toISOString(), to: to.toISOString(), data: body?.data ?? body };
    }
  });

  defineTool(server, options, {
    name: "get_credits",
    title: "Available credits",
    description: "Shows the account's available promotional/prepaid credit.",
    run: async (_args, session) => {
      const accountId = (await session.requireAccountId());
      const body = await session.api
        .get(`pricing/v1/accounts/${accountId}/credits/available`)
        .catch(() => session.api.get(`pricing/v1/accounts/${accountId}/availableCredits`));
      const data = body?.data ?? body;
      return compact({
        availableCredit: data?.credits?.availableCredit ?? data?.total_available_credit ?? data?.availableCredit ?? data?.available,
        currency: data?.currency || "USD",
        details: data
      });
    }
  });

  defineTool(server, options, {
    name: "get_account_limits",
    title: "Account limits",
    description: "Shows the account's plan limits (how many projects, environments, apps, etc. it may create).",
    run: async (_args, session) => unwrap(await session.api.get(`user/v1/accountLimits/${(await session.requireAccountId())}`))
  });

  defineTool(server, options, {
    name: "get_pricing_catalog",
    title: "Pricing catalog",
    description: "Hourly and approximate monthly price of every instance type (vCPU, memory, storage). Use it to choose an instance type or estimate cost.",
    auth: false,
    run: async (_args, session) => {
      const body = await session.api.get("pricing/v1/public/pricing-catalog", { auth: false });
      // The service returns numbers as strings ("16.0000"); convert them.
      const num = (value) => (value === undefined || value === null || value === "" ? undefined : Number(value));
      return asArray(pricingData(body))
        .map((row) =>
          compact({
            instanceType: row.instanceType,
            vcpu: num(row.cpuVcpu),
            memoryGb: num(row.memoryGb),
            storageGb: num(row.storageGb),
            currency: row.currency,
            perHour: num(row.instanceHourRate),
            approxPerMonth: row.instanceHourRate !== undefined ? Math.round(Number(row.instanceHourRate) * 730 * 100) / 100 : undefined
          })
        )
        .sort((a, b) => (a.perHour ?? 0) - (b.perHour ?? 0));
    }
  });
}
