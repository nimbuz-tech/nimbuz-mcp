// Builds the Nimbuz MCP server. The same server is used by the stdio entry point
// (bin/nimbuz-mcp.js) and, later, by a Streamable HTTP entry point.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { optionsFromEnv, VERSION } from "./options.js";
import * as prompts from "./prompts.js";
import * as account from "./tools/account.js";
import * as ai from "./tools/ai.js";
import * as apps from "./tools/apps.js";
import * as billing from "./tools/billing.js";
import * as cron from "./tools/cron.js";
import * as domains from "./tools/domains.js";
import * as logs from "./tools/logs.js";
import * as metrics from "./tools/metrics.js";
import * as projects from "./tools/projects.js";
import * as tools from "./tools/tools.js";

const TOOLSET_MODULES = { projects, apps, tools, domains, ai, cron, logs, metrics, billing };

const INSTRUCTIONS = `Nimbuz Cloud is a PaaS organised as Project → Environment (production, staging, …) → Apps (built from Git or an archive) and managed Tools (PostgreSQL, MongoDB, n8n, …).
- Most tools take optional "project" and "environment" (name or ID). If they are omitted, defaults apply; if a call says several exist, ask the user or pass one explicitly.
- Start with whoami if anything reports an authentication or permission problem. The server acts with an account API key; its permissions (projects, environments, actions) are managed in the Nimbuz portal under API keys.
- For a failing app: get_app_status → get_logs (grep "error") → get_logs build=true → get_app_metrics.
- Secret values are masked in all output.
- Changes: tools that create, change or delete things act immediately and may cost money. Confirm the plan with the user first. Destructive tools (delete_*, revoke_*, remove_*, unexpose_app) need "confirm" set to the exact resource name, which you get from the user.
- Builds take minutes: pass waitSeconds (up to 600) to wait, or check later with get_app_status.`;

export { VERSION };

/**
 * @param {object} [overrides] option overrides (otherwise read from the environment)
 */
export function createServer(overrides = {}) {
  const options = { ...optionsFromEnv(process.env), ...overrides };
  if (!(options.toolsets instanceof Set)) options.toolsets = new Set(options.toolsets);
  const server = new McpServer({ name: "nimbuz", title: "Nimbuz Cloud", version: VERSION }, { instructions: INSTRUCTIONS });
  account.register(server, options);
  for (const [name, module] of Object.entries(TOOLSET_MODULES)) {
    if (options.toolsets.has(name)) module.register(server, options);
  }
  prompts.register(server, options);
  return server;
}
