// Prompt templates: ready-made workflows the user can pick in MCP clients.
import { z } from "zod";

const text = (value) => ({ messages: [{ role: "user", content: { type: "text", text: value } }] });

export function register(server, options) {
  server.registerPrompt(
    "diagnose_app",
    {
      title: "Diagnose an app",
      description: "Find out why a Nimbuz app is failing or slow.",
      argsSchema: { app: z.string().describe("App name"), environment: z.string().optional() }
    },
    ({ app, environment }) =>
      text(
        `Diagnose the Nimbuz app "${app}"${environment ? ` in environment "${environment}"` : ""}. ` +
          "Use get_app_status, list_releases, get_logs (grep error, then build=true if the latest release failed) and get_app_metrics. " +
          "Explain the most likely cause in plain words and propose a fix. Do not change anything without asking me."
      )
  );

  server.registerPrompt(
    "cost_report",
    {
      title: "Cost report",
      description: "Summarise this month's Nimbuz spend and where it goes.",
      argsSchema: {}
    },
    () =>
      text(
        "Give me a short Nimbuz cost report: get_month_to_date_cost by project, get_cost_forecast, get_credits, and get_status for the biggest environment. " +
          "Point out stopped-but-billed or oversized workloads (compare get_app_metrics with get_pricing_catalog) and estimate savings."
      )
  );

  if (options.readOnly) return;
  server.registerPrompt(
    "deploy_app",
    {
      title: "Deploy an app",
      description: "Create or update a Nimbuz app from a Git repository and wait until it runs.",
      argsSchema: { repo: z.string().describe("Git repository URL or owner/repo"), name: z.string().optional().describe("App name"), environment: z.string().optional() }
    },
    ({ repo, name, environment }) =>
      text(
        `Deploy ${repo} to Nimbuz${name ? ` as app "${name}"` : ""}${environment ? ` in environment "${environment}"` : ""}. ` +
          "First check list_apps (update or redeploy if the app exists) and get_environment_usage. Ask me before creating anything that costs money, " +
          "pick a small instance (get_pricing_catalog), then create_app or redeploy_app with waitSeconds 300. If the build fails, read get_logs build=true and explain."
      )
  );
}
