# Contributing

Thanks for helping improve the Nimbuz MCP server. Issues and pull requests are welcome on [GitHub](https://github.com/nimbuz-tech/nimbuz-mcp).

## Setup

You need Node.js 18 or newer.

```bash
git clone https://github.com/nimbuz-tech/nimbuz-mcp.git
cd nimbuz-mcp
npm install
npm test
```

The tests run against a mock Nimbuz API, so they need no account or key.

To try your local copy in a real client, point the client at `bin/nimbuz-mcp.js` instead of `npx`:

```bash
claude mcp add nimbuz-dev -e NIMBUZ_API_KEY=nmz_… -- node /path/to/nimbuz-mcp/bin/nimbuz-mcp.js
```

Or open it in the MCP Inspector with `npm run inspect`. Add `-e NIMBUZ_DEBUG=true` to see every HTTP call on stderr, with secrets redacted.

## Code layout

| Path | What it holds |
| --- | --- |
| `bin/nimbuz-mcp.js` | stdio entry point |
| `src/server.js` | builds the server: instructions, tool groups, prompts |
| `src/options.js` | reads the environment variables |
| `src/core/client.js` | HTTP client: `X-API-Key` auth, error shapes, hints |
| `src/core/session.js` | per-call state: API key, CLI profile, name → ID resolution, defaults |
| `src/core/spec.js` | request bodies for create/update calls, merged with the current record |
| `src/core/workloads.js` | live status, rollout polling, slim views of apps and tools |
| `src/core/redact.js`, `format.js` | masking secrets, compact results |
| `src/tools/*.js` | one module per tool group (`projects`, `apps`, `tools`, …) |
| `src/prompts.js` | prompt templates |
| `scripts/gen-docs.js` | generates `docs/TOOLS.md` |
| `test/` | `unit`, `e2e` (read tools) and `write` tests; mock routes in `helpers.js` |

## Guidelines

- Plain JavaScript, ES modules, no build step. 2-space indent, double quotes, `node:` built-ins, small pure functions.
- Only two dependencies: `@modelcontextprotocol/sdk` and `zod`. Please don't add others.
- **stdout is the MCP channel.** Never `console.log`; diagnostics go through `options.log` (stderr, only with `NIMBUZ_DEBUG`).
- Never log or return a key, token, password or secret value. Mask with `redact()` / `maskApiKey()`.

## Adding a tool

1. Add it to the right module in `src/tools/` with `defineTool(server, options, { name, title, description, input, kind, run })`.
2. Describe every input with `.describe(...)`: the model reads these descriptions to decide how to call the tool.
3. Set `kind` to `read`, `write` or `destructive`. Read-only mode skips everything that isn't `read`. Destructive tools spread `confirmShape(...)` into `input` and call `requireConfirm(...)` before the API call. Tools that return secrets set `sensitive: true`.
4. Resolve the project and environment with `session.scope(args)` (spread `scopeShape` into `input`). Accept names, not just IDs.
5. Return slim, plain data. Throw `ToolError` / `NotFoundError` with a helpful `hint` for errors.
6. Add tests (`test/e2e.test.js` for reads, `test/write.test.js` for changes; mock routes in `test/helpers.js`).
7. Run `npm run docs` to update `docs/TOOLS.md`, then `npm test`. A test fails if the docs are out of date.

## Pull requests

- Keep each PR to one change, with tests.
- Add a line under a new "Unreleased" heading in `CHANGELOG.md` for anything users will notice.
- CI runs the tests on Node 18, 20, 22 and 24.

## Releases

Maintainers release from GitHub Actions; nothing is published from a laptop.

1. Bump `version` in `package.json` and both `version` fields in `server.json` (a test checks they match).
2. Turn "Unreleased" in `CHANGELOG.md` into the version and date.
3. Merge to `main`, then tag and push:

   ```bash
   git tag v1.2.3 && git push origin v1.2.3
   ```

`.github/workflows/release.yml` then:
1. runs the tests
2. publishes to npm with trusted publishing (no token; provenance is attached automatically)
3. waits for npm to serve the new version
4. publishes `server.json` to the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.nimbuz-tech/nimbuz-mcp`

If a run fails after the npm step, re-run the failed job: it skips versions that are already on npm.
