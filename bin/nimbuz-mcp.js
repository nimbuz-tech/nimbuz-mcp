#!/usr/bin/env node
// stdio entry point: the MCP client (Claude Code, Claude Desktop, Cursor, …) starts this
// process and talks JSON-RPC over stdin/stdout. Never write to stdout from here.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createServer, VERSION } from "../src/server.js";

const [major] = process.versions.node.split(".").map(Number);
if (major < 18) {
  process.stderr.write(`nimbuz-mcp requires Node.js 18 or newer (found ${process.versions.node}).\n`);
  process.exit(1);
}

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  process.stderr.write(`${VERSION}\n`);
  process.exit(0);
}

try {
  const server = createServer();
  await server.connect(new StdioServerTransport());
} catch (error) {
  process.stderr.write(`nimbuz-mcp: ${error?.message ?? error}\n`);
  process.exit(1);
}
