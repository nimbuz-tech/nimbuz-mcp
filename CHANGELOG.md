# Changelog

## 0.2.3 — 2026-12-05

Documentation release; no behaviour changes.

- README: the portal menu for API keys is *Account Information → API Keys*.

## 0.2.2 — 2026-12-05

Documentation release; no behaviour changes.

- README rewritten: setup for Claude Code, Claude Desktop, Cursor, VS Code (key prompt via `inputs`) and Windsurf, how API keys and permissions work, a tool overview, safety for changes and a troubleshooting table.
- New `docs/TOOLS.md`: every tool with its inputs, generated from the code by `npm run docs`; a test keeps it current.
- New `CONTRIBUTING.md` (setup, layout, adding a tool, releases) and `SECURITY.md` (reporting, how keys and data are handled).
- Every tool input now has a description, which also helps models call the tools correctly.

## 0.2.1 — 2026-12-05

- Listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.nimbuz-tech/nimbuz-mcp` (`mcpName` in package.json, `server.json`).
- Releases are published from GitHub Actions: npm with trusted publishing and provenance, then the MCP Registry.
- README: the quick start is one command with `NIMBUZ_API_KEY`; `nimbuz login` is the alternative.
- package.json links to the GitHub repository.

## 0.2.0 — 2026-12-05

Changes, and account API keys.

- **Auth is now an account API key** (`nmz_<id>_<secret>`), the same scheme as the Nimbuz CLI:
  - It comes from `NIMBUZ_API_KEY`, or from the key saved by `nimbuz login`.
  - It is sent as `X-API-Key`.
  - Its format is checked before any call, and it is only ever shown masked.
  - Password-login tokens (`NIMBUZ_TOKEN`, JWT expiry checks) are gone.
- Account ID comes from `NIMBUZ_ACCOUNT_ID`, then the CLI profile's `accountId`, then the costs API (which echoes the key's own account, as `nimbuz login` does).
- `get_logs` keeps the service's order when a page's timestamps all tie (previously such a burst came out reversed).
- Gateway API key errors have specific hints:
  - `API_KEY_NOT_ALLOWED`
  - `API_KEY_ENDPOINT_NOT_ALLOWED`
  - `API_KEY_RATE_LIMITED`
  - `API_KEY_VERIFY_UNAVAILABLE`
  - `ACCOUNT_INACTIVE` and `ACCOUNT_DEACTIVATED`
  - 401/403 explain key permissions.
- `whoami` shows the masked key, its source and the account, and proves the key works by listing projects.
- 30 write tools for:
  - projects and environments
  - apps: create from Git or a local archive, update, redeploy, variables and secrets, start/stop/restart, cancel build, delete
  - managed tools: install, update, resize, start/stop, delete
  - domains
  - AI endpoints
  - cron jobs
- How changes behave:
  - Destructive tools need `confirm` set to the exact name.
  - Updates merge with the current configuration.
  - Rollouts can be awaited with `waitSeconds`, with MCP progress notifications.
  - `NIMBUZ_MCP_READ_ONLY=true` hides every write tool.
- Prompts: `deploy_app`, `diagnose_app`, `cost_report`.

## 0.1.0 — not published

First version: read-only.

- stdio MCP server `nimbuz-mcp` (`npx -y @nimbuz-tech/mcp`).
- Auth from `NIMBUZ_TOKEN` or the Nimbuz CLI's saved login, re-read on every call. Expired 7-day tokens are reported before any API call. Opaque (non-JWT) API keys are supported; `NIMBUZ_ACCOUNT_ID` supplies the account ID for billing.
- 35 read-only tools across projects, environments, apps, managed tools, domains, AI endpoints, cron jobs, logs, metrics and billing.
- Name resolution for project, environment, app and tool (exact, case-insensitive, unique prefix), with defaults from `NIMBUZ_PROJECT` / `NIMBUZ_ENV` and `nimbuz use`.
- Secrets masked everywhere. `get_app_secrets` / `get_tool_connection` are only available with `NIMBUZ_MCP_ALLOW_SECRETS=true`.
- Toolsets (`NIMBUZ_MCP_TOOLSETS`). Compact output: metric summaries, log line limits, truncation.
- Verified against the dev API: all 35 read tools succeed. Fixes from that check:
  - releases (and build logs) now send `deploymentId` as a query parameter, which the service requires
  - account limits use the correct path
  - environment quotas parse `{allocatedLimits, usedResources}`
  - tool charts show their name instead of a catalog UUID
  - catalog descriptions are shortened
  - month-to-date cost explains rows that have no group key
