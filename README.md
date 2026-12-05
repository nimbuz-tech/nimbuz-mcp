# Nimbuz MCP Server

**Let Claude, Cursor and other AI agents work with [Nimbuz Cloud](https://nimbuz.tech)**: projects, environments, apps, managed tools, logs, metrics and billing, through the [Model Context Protocol](https://modelcontextprotocol.io).

```bash
claude mcp add nimbuz -e NIMBUZ_API_KEY=nmz_… -- npx -y @nimbuz-tech/mcp
```

Create the key in the Nimbuz portal under *Account → API keys*. Using the [Nimbuz CLI](https://www.npmjs.com/package/@nimbuz-tech/cli) already? Run `nimbuz login` once and leave out `-e NIMBUZ_API_KEY=…`: the server reuses the CLI's key.

Then ask: *"Why is the api app in shop-api production failing?"*, *"Deploy github.com/acme/web to staging"* or *"How much have I spent this month?"*

> **Status: 0.2.** Reads and changes projects, environments, apps, managed tools, domains, AI endpoints and cron jobs. Set `NIMBUZ_MCP_READ_ONLY=true` to only look. Listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.nimbuz-tech/nimbuz-mcp) as `io.github.nimbuz-tech/nimbuz-mcp`.

## How it works

Your AI client starts `nimbuz-mcp` on your machine and talks to it over stdin/stdout. When the model calls a tool, the server calls `https://api.nimbuz.tech` with **your account API key**, so it can do exactly what that key is allowed to do and nothing more. Nothing is hosted, and no data passes through anyone else.

## Requirements

- Node.js 18 or newer
- A Nimbuz **account API key** (`nmz_…`), created in the portal under *Account → API keys*. Give it to the server in **one** of two ways:
  - `NIMBUZ_API_KEY` in the server's environment, as in the commands below. Simplest; the client keeps the key in its MCP config.
  - `nimbuz login` with the [Nimbuz CLI](https://www.npmjs.com/package/@nimbuz-tech/cli). The key is saved in `~/.nimbuz-cli/config.json` (readable only by you), never lands in your shell history, and is shared with the CLI. The server re-reads it on every call, so no restart is needed after a new login.

  `NIMBUZ_API_KEY` wins when both are set.

What the key may do is set in the portal: permissions per project, environment and action, an optional endpoint allow-list and an optional expiry. A good pattern is a dedicated key for your AI client, for example read-only everywhere and write access only on staging. Keys can never manage users, policies, 2FA or other keys. The key is sent as `X-API-Key` and shown only masked (`nmz_<id>_…`).

## Setup

### Claude Code

```bash
claude mcp add nimbuz -e NIMBUZ_API_KEY=nmz_… -- npx -y @nimbuz-tech/mcp
# with a default project and environment:
claude mcp add nimbuz -e NIMBUZ_API_KEY=nmz_… -e NIMBUZ_PROJECT=shop-api -e NIMBUZ_ENV=production -- npx -y @nimbuz-tech/mcp
# key saved by `nimbuz login` instead:
claude mcp add nimbuz -- npx -y @nimbuz-tech/mcp
```

Add `--scope user` to use it in every project. `--scope project` writes `.mcp.json` for your team: don't put a key there; let each person use `nimbuz login`.

### Claude Desktop, Cursor, VS Code, Windsurf

Add this to the client's MCP config (Claude Desktop: *Settings → Developer → Edit Config*):

```json
{
  "mcpServers": {
    "nimbuz": {
      "command": "npx",
      "args": ["-y", "@nimbuz-tech/mcp"],
      "env": { "NIMBUZ_API_KEY": "nmz_…" }
    }
  }
}
```

## Configuration

| Variable | Purpose |
| --- | --- |
| `NIMBUZ_API_KEY` | Account API key (`nmz_…`). Overrides the key saved by `nimbuz login`. |
| `NIMBUZ_PROJECT` / `NIMBUZ_ENV` | Default project / environment (name or ID). |
| `NIMBUZ_MCP_TOOLSETS` | Tool groups to load: `default` (projects, apps, tools, logs, metrics), `all`, or a list such as `apps,logs,billing`. Groups: `projects apps tools domains ai cron logs metrics billing`. |
| `NIMBUZ_MCP_ALLOW_SECRETS` | `true` adds `get_app_secrets` and `get_tool_connection`, which return passwords in plain text. **Off by default**; everything else masks secrets. |
| `NIMBUZ_MCP_READ_ONLY` | `true` never loads tools that change things. |
| `NIMBUZ_ACCOUNT_ID` | Account ID for billing tools. Default: the one saved by `nimbuz login`, else discovered from the costs API (needs a key with billing access). |
| `NIMBUZ_PROFILE` / `NIMBUZ_CONFIG_DIR` | Which CLI profile / config directory to read. |
| `NIMBUZ_API_URL` | API base URL (default `https://api.nimbuz.tech`). |
| `NIMBUZ_TIMEZONE` | Time zone for log timestamps. |
| `NIMBUZ_DEBUG` | `true` logs HTTP calls to stderr, with secrets redacted. |

If a call doesn't name a project or environment, the server uses, in order:
1. `NIMBUZ_PROJECT` / `NIMBUZ_ENV`
2. the CLI's `nimbuz use` context
3. the only one that exists

If none of these decides it, the tool asks the model to choose and lists the names. Names match exactly, case-insensitively, or by a unique prefix.

## Tools

| Group | Tools |
| --- | --- |
| *(always)* | `whoami`, `get_status` |
| projects | `list_projects`, `get_project`, `list_environments`, `get_environment`, `get_environment_usage`; changes: `create_project`, `update_project`, `delete_project`, `create_environment`, `update_environment`, `delete_environment` |
| apps | `list_apps`, `get_app`, `get_app_status`, `list_releases`, `get_app_secrets`*; changes: `create_app`, `update_app`, `redeploy_app`, `set_app_variables`, `control_app` (start/stop/restart), `cancel_build`, `delete_app` |
| tools | `list_tool_catalog`, `get_tool_catalog_entry`, `list_tools`, `get_tool`, `get_tool_connection`*; changes: `install_tool`, `update_tool`, `resize_tool`, `control_tool`, `delete_tool` |
| logs | `get_logs` (runtime or `build: true`; `since`, `from`/`to`, `grep`, `lines`) |
| metrics | `get_app_metrics`, `get_tool_metrics`, `get_environment_metrics`, `get_container_metrics` |
| domains | `list_domains`; changes: `expose_app`, `add_custom_domain`, `verify_custom_domain`, `remove_custom_domain`, `unexpose_app` |
| ai | `list_ai_models`, `list_ai_endpoints`, `get_ai_usage`; changes: `create_ai_endpoint`, `rotate_ai_key`*, `set_ai_rate_limit`, `revoke_ai_endpoint` |
| cron | `list_cronjobs`, `list_cron_executions`; changes: `create_cronjob`, `control_cronjob`, `delete_cronjob` |
| billing | `list_invoices`, `get_invoice`, `get_invoice_pdf_url`, `get_month_to_date_cost`, `get_cost_forecast`, `get_cost_explorer`, `get_credits`, `get_account_limits`, `get_pricing_catalog` |

\* only with `NIMBUZ_MCP_ALLOW_SECRETS=true`. Without it, `create_ai_endpoint` creates the endpoint but does not return its key.

Safety for changes:
- Tools carry MCP annotations (`readOnlyHint`, `destructiveHint`), so clients can ask before running them.
- Destructive tools (`delete_*`, `revoke_ai_endpoint`, `remove_custom_domain`, `unexpose_app`) also need `confirm` set to the exact resource name.
- Updates merge with the current configuration. Variables and secrets you don't mention are kept.
- Builds are asynchronous. `create_app`, `update_app`, `redeploy_app`, `set_app_variables` and `control_app` accept `waitSeconds` (up to 600): they report progress and return the final status, or "still rolling out" instead of failing.

Prompts: `deploy_app`, `diagnose_app`, `cost_report`.

Results are compact JSON:
- Metrics are summarised (current/avg/max vs limit) rather than raw time series.
- Logs return only the recent lines you ask for.
- Very large results are truncated with a hint to narrow the query.

## Development

```bash
npm install
npm test           # unit + end-to-end tests against a mock API (node:test)
npm run inspect    # open the MCP Inspector against the local server
```

Layout:
- `bin/nimbuz-mcp.js`: stdio entry
- `src/server.js`: builds the server
- `src/core/`: HTTP client (API key auth), CLI config, name resolution, request bodies (`spec.js`), rollout polling, redaction, formatting
- `src/prompts.js`: prompt templates
- `src/tools/`: one module per tool group
- `test/`: tests

See [AGENTS.md](AGENTS.md) for contributor and agent guidelines.

## License

MIT © Nimbuz
