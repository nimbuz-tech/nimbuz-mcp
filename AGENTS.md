# AGENTS.md

Guidance for AI coding agents working on this repository.

- **Runtime:** Node.js ≥ 18, ES modules, plain JavaScript (no build step). This matches the style of `@nimbuz-tech/cli`: 2-space indent, double quotes, `node:` built-ins, small pure functions.
- **Dependencies:** only `@modelcontextprotocol/sdk` and `zod`. Don't add others.
- **stdout is the MCP channel.** Never `console.log`. Diagnostics go through `options.log` (stderr, only with `NIMBUZ_DEBUG`).
- **Adding a tool:**
  1. Add it to the right module in `src/tools/` with `defineTool(server, options, { name, title, description, input, kind, sensitive, run })`.
  2. `run(args, session)` returns plain data; errors are thrown (use `ToolError`/`NotFoundError` with a helpful `hint`).
  3. `kind` is `read`, `write` or `destructive`. Read-only mode skips non-read tools. `sensitive: true` tools only load with `NIMBUZ_MCP_ALLOW_SECRETS=true`.
  4. Resolve scope with `session.scope(args)` (spread `scopeShape` into `input`). Never ask for raw IDs when a name works.
  5. Return slim data: pick useful fields and mask secrets with `redact()`.
  6. Describe every input with `.describe(...)`, add a test in `test/e2e.test.js` or `test/write.test.js` (mock routes in `test/helpers.js`), run `npm run docs` to regenerate `docs/TOOLS.md`, then `npm test` (it fails if the docs are stale).
- **Ported code:** `src/core/client.js` and parts of `session.js`/`workloads.js` mirror `nimbuz-cli/src/core/http.js`, `context.js` and `lib/workloads.js`. Fix bugs in both places until they move into a shared package.
- **Auth:** account API keys only (`X-API-Key`, from `NIMBUZ_API_KEY` or the CLI profile's `apiKey`). Never print a key unmasked (`maskApiKey`). API keys cannot call `/user/v1/user/**`, `/user/v1/policies/**`, `/user/v1/api-keys/**` or `/backoffice/**`; don't build tools on them.
- **Write tools:** `kind: "write"` or `"destructive"`. Destructive tools take `confirmShape(...)` and call `requireConfirm` before the API call. Merge with the current record before PUTs that replace whole blocks (`src/core/spec.js`). Never echo secret inputs back.
- **Secrets:** never log tokens, passwords or secret values; debug output goes through `redactText`.
- **Docs:** user-facing docs are `README.md`, `docs/TOOLS.md` (generated), `CONTRIBUTING.md` and `SECURITY.md`. Keep claims in them true to the code.
- **Releasing:** bump `version` in `package.json` **and** `server.json` (both `version` fields; a test checks they match), add a CHANGELOG entry, commit, then push a tag `vX.Y.Z`. `.github/workflows/release.yml` tests, publishes to npm (trusted publishing, no token), waits for npm, then publishes `server.json` to the MCP Registry (GitHub OIDC). Never publish from a laptop.
