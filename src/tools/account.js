import { unwrap } from "../core/client.js";
import { asArray, compact } from "../core/util.js";
import { slimApp, slimTool, withLiveStatus } from "../core/workloads.js";
import { defineTool, scopeInfo, scopeShape } from "./define.js";

async function settle(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

export function register(server, options) {
  defineTool(server, options, {
    name: "whoami",
    title: "Who am I",
    description:
      "Shows which Nimbuz API key (masked) and account this server acts as, whether the key works, the default project/environment, and which tool groups are enabled. Call this first if other tools report authentication errors.",
    auth: false,
    run: async (_args, session) => {
      const info = {
        authenticated: false,
        apiUrl: session.apiUrl,
        apiKey: session.keyInfo,
        accountId: session.configuredAccountId ?? undefined,
        defaults: compact({
          project: options.project || session.profile.project?.name,
          environment: options.environment || session.profile.environment?.name
        }),
        server: { toolsets: [...options.toolsets], readOnly: options.readOnly, secretsEnabled: options.allowSecrets }
      };
      try {
        session.requireAuth();
        // API keys cannot read the user profile; listing projects proves the key works.
        const projects = await session.listProjects();
        info.authenticated = true;
        info.projects = projects.length;
        info.accountId = await session.accountId() ?? undefined;
        if (!info.accountId) info.note = "Account ID unknown (this key may have no billing access). Billing tools need it: set NIMBUZ_ACCOUNT_ID or run `nimbuz login --account <id>`.";
      } catch (error) {
        info.error = error.message;
        info.hint = error.hint;
      }
      return compact(info);
    }
  });

  defineTool(server, options, {
    name: "get_status",
    title: "Environment overview",
    description: "Overview of one environment: workload counts, every app and tool with its live status, and this month's spend and forecast.",
    input: { ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const accountId = await session.accountId();
      const [counts, apps, tools, forecast] = await Promise.all([
        settle(session.api.get("deployment/v1/dashboard/status", { query: { projectId: scope.projectId, environmentId: scope.environmentId } }).then(unwrap)),
        settle(session.listApps(scope).then((items) => withLiveStatus(session, scope, items))),
        settle(session.listTools(scope).then((items) => withLiveStatus(session, scope, [...items], "tool"))),
        accountId ? settle(session.api.get("pricing/v1/costs/forecast", { query: { account_id: accountId, group_by: "none" } }).then((b) => b?.data ?? b)) : Promise.resolve({ ok: false })
      ]);
      const result = { ...scopeInfo(scope) };
      if (counts.ok) result.workloads = counts.value;
      result.apps = apps.ok ? apps.value.map(slimApp) : { error: apps.error };
      const chartNames = tools.ok && tools.value.length ? await session.chartNames() : undefined;
      result.tools = tools.ok ? tools.value.map((tool) => slimTool(tool, chartNames)) : { error: tools.error };
      if (forecast.ok && forecast.value) {
        const total = asArray(forecast.value.totals)[0] ?? {};
        const projection = asArray(forecast.value.projection_mtd_rich)[0] ?? {};
        const projected = projection.projected_total?.blended ?? projection.projected_total;
        result.accountSpend = compact({
          currency: forecast.value.currency || total.currency,
          spentThisMonth: total.total_cost,
          projectedThisMonth: typeof projected === "number" ? projected : undefined,
          note: "Account-wide, all projects."
        });
      }
      return result;
    }
  });
}
