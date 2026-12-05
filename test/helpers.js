import { mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createServer } from "../src/server.js";
import { parseToolsets } from "../src/options.js";

/** A well-formed (fake) account API key: nmz_<12 hex>_<43 chars>. */
export const API_KEY = `nmz_0123456789ab_${"A".repeat(43)}`;

/** Marks a mock response as a Server-Sent Events stream with one event. */
export function sse(data) {
  return { __sse: data };
}

/**
 * Starts a mock API. `routes` maps "METHOD /path" to (req) => [status, body] | body.
 * Every request is recorded in `requests`.
 */
export async function mockApi(routes) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url, "http://localhost");
    const record = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
    requests.push(record);
    const handler = routes[`${req.method} ${url.pathname}`];
    if (!handler) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", error: { code: "NOT_FOUND", message: `No mock for ${req.method} ${url.pathname}` } }));
      return;
    }
    let result = typeof handler === "function" ? await handler(record) : handler;
    let status = 200;
    if (Array.isArray(result) && typeof result[0] === "number") [status, result] = result;
    if (result && typeof result === "object" && "__sse" in result) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`: hello\n\nevent: update\ndata: ${JSON.stringify(result.__sse)}\n\n`);
      // Keep the stream open like the real server; the client aborts after the first event.
      req.on("close", () => res.end());
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    find: (method, pathname) => requests.filter((r) => r.method === method && r.path === pathname),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      })
  };
}

/** A temporary CLI config directory, optionally with a saved profile. */
export async function tempConfigDir(profile) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nimbuz-mcp-test-"));
  if (profile) {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ version: 2, currentProfile: "default", profiles: { default: profile } }));
  }
  return dir;
}

/**
 * Connects an MCP client to a fresh server over an in-memory transport.
 * Returns { client, call(name, args) → {text, json, isError}, close }.
 */
export async function connect(options = {}) {
  const configDir = options.configDir ?? (await tempConfigDir());
  const server = createServer({
    apiKey: undefined,
    apiUrl: undefined,
    project: undefined,
    environment: undefined,
    accountId: undefined,
    log: undefined,
    liveStatusTimeoutMs: 1500,
    readOnly: false,
    allowSecrets: false,
    ...options,
    configDir,
    toolsets: options.toolsets ?? parseToolsets("all")
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const text = result.content?.[0]?.text ?? "";
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { text, json, isError: Boolean(result.isError) };
    },
    async toolNames() {
      return (await client.listTools()).tools.map((t) => t.name);
    },
    close: () => client.close()
  };
}

export const PROJECT_ID = "3f9b2c1e-8a4d-4f6e-9b0a-1c2d3e4f5a6b";
export const APP_ID = "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f";

/** Routes for a typical account: one project "shop-api" with production + staging. */
export function baseRoutes(extra = {}) {
  return {
    "GET /project/v1/projects": { status: "success", data: [{ id: PROJECT_ID, name: "shop-api", description: "Shop" }] },
    // With an API key the costs API scopes to the key's account and echoes it (projects carry no account_id).
    "GET /pricing/v1/costs/mtd": (req) => ({ success: true, data: { scope: { account_id: req.query.account_id ?? "acct-1" }, group_by: req.query.group_by, rows: [] } }),
    "GET /project/v1/environments": (req) =>
      req.query.id
        ? { status: "success", data: { id: req.query.id, name: "production", region: "ap-south-1", cpuMaxUserLimit: 4, cpuMaxPlatformLimit: 8, resourceQuotas: { hard: { cpu: "4" }, used: { cpu: "1" } } } }
        : {
            status: "success",
            data: [
              { id: "env-prod1", name: "production", region: "ap-south-1" },
              { id: "env-stag1", name: "staging", region: "ap-south-1" }
            ]
          },
    "GET /deployment/v1/deployments/list": {
      status: "success",
      data: [
        {
          id: APP_ID,
          name: "api",
          status: "SUCCESS",
          application: { instanceType: "small.m", replicas: 1 },
          network: { port: 3000, appIngressDomain: "api-shop.nimbuz.app" },
          sourceCode: { type: "vcs", gitUrl: "https://github.com/acme/shop-api.git -b main" }
        }
      ]
    },
    "GET /statusengine/workloads": sse({ data: [{ workloadId: APP_ID, status: "RUNNING", statusReason: "All pods ready" }] }),
    ...extra
  };
}
