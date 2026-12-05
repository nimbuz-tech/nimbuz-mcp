# Security

## Reporting a vulnerability

Please report security problems privately, not in public issues: use **[Report a vulnerability](https://github.com/nimbuz-tech/nimbuz-mcp/security/advisories/new)** on this repository's Security tab. Include what you found, how to reproduce it, and which version you used. We'll reply as soon as we can and credit you in the fix if you wish.

Only the latest release receives fixes.

## How the server handles your key and data

- **Runs locally.** Your MCP client starts the server on your machine. It talks only to the Nimbuz API (`https://api.nimbuz.tech`, or `NIMBUZ_API_URL`). The one exception: when you deploy from a local archive, the archive is uploaded to a short-lived pre-signed URL that the Nimbuz API hands out. There is no telemetry.
- **API key.** It is read from `NIMBUZ_API_KEY` or the Nimbuz CLI's config (`~/.nimbuz-cli/config.json`), sent only in the `X-API-Key` header, and only ever shown masked (`nmz_<id>_…`).
- **Least privilege.** The server can do no more than the key's permissions in the portal allow. Use a dedicated key for AI clients with only the projects, environments and actions they need.
- **Secrets stay masked.** Passwords, connection strings and app secrets are masked in every result. Tools that return them in plain text only load with `NIMBUZ_MCP_ALLOW_SECRETS=true`.
- **Changes need intent.** `NIMBUZ_MCP_READ_ONLY=true` removes every tool that changes things, and destructive tools require the exact resource name as confirmation.
- **Debug output is redacted.** `NIMBUZ_DEBUG=true` logs HTTP calls to stderr with keys and secrets removed.
- **Releases are verifiable.** Every npm release is built and published by GitHub Actions with [provenance](https://docs.npmjs.com/generating-provenance-statements), so you can check it came from this repository.
