// End-to-end: MCP client ↔ server (in memory) ↔ mock Nimbuz API over HTTP.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { API_KEY, APP_ID, PROJECT_ID, baseRoutes, connect, mockApi, tempConfigDir } from "./helpers.js";

let api;

before(async () => {
  api = await mockApi(
    baseRoutes({
      "GET /deployment/v1/deployments": {
        status: "success",
        data: {
          id: APP_ID,
          name: "api",
          status: "SUCCESS",
          application: { instanceType: "small.m", replicas: 1, startCommand: "npm start" },
          network: { port: 3000, appIngressDomain: "api-shop.nimbuz.app" },
          environment: { NODE_ENV: "production" },
          secret: { DATABASE_URL: "postgres://user:pass@db/shop" },
          sourceCode: { type: "vcs", gitUrl: "https://github.com/acme/shop-api.git -b main" }
        }
      },
      // Like the real service: deploymentId is read from the query string (not the path),
      // results are newest first and paginated.
      [`GET /deployment/v1/deployments/${APP_ID}/releases`]: (req) => {
        const all = [
          { id: "rel-2", releaseNumber: 2, status: "FAILED", jobName: "build-api-2", createdAt: "2026-11-02T10:00:00Z" },
          { id: "rel-1", releaseNumber: 1, status: "SUCCESS", jobName: "build-api-1", createdAt: "2026-11-01T10:00:00Z" }
        ].filter((r) => req.query.deploymentId === APP_ID);
        const limit = Number(req.query.limit) || 10;
        return { status: "success", data: { releases: all.slice(0, limit), pagination: { page: 1, limit, total: all.length, totalPages: Math.ceil(all.length / limit) } } };
      },
      "POST /logs/v1/logs": (req) =>
        req.body.logType === "job"
          ? { status: "success", data: { page: 1, totalPages: 1, totalItems: 2, logs: ["2026-11-02T10:00:02Z npm ERR! missing script", "2026-11-02T10:00:01Z npm ci"] } }
          : {
              status: "success",
              data: {
                page: 1,
                totalPages: 1,
                totalItems: 3,
                logs: ["2026-11-05T10:00:03Z GET /health 200", "2026-11-05T10:00:02Z ERROR db timeout", "2026-11-05T10:00:01Z listening on :3000"]
              }
            },
      "GET /metrics/v1/resources": (req) => ({
        status: "success",
        data: {
          usageRange: { data: { result: [{ values: [[1, req.query.resourceType === "cpu" ? "100" : "104857600"], [2, req.query.resourceType === "cpu" ? "300" : "209715200"]] }] } },
          limit: { data: { result: [{ value: [2, req.query.resourceType === "cpu" ? "500" : "536870912"] }] } }
        }
      }),
      "GET /deployment/v1/tools/installed": { status: "success", data: [{ id: "tool-1", name: "orders-db", supportedToolsId: "pg", status: "Running", instanceType: "small.r", privateHost: "orders-db.env-prod1.svc" }] },
      "GET /user/v1/accountLimits/acct-1": { status: "success", data: { max_projects: 3, max_environments: 9 } },
      "GET /deployment/v1/tools/values": { status: "success", data: { values: { "auth.postgresPassword": "s3cret", "primary.persistence.size": "1Gi" } } },
      "GET /deployment/v1/tools/supported": {
        status: "success",
        data: [{ id: "pg", name: "PostgreSQL", chart: "postgresql", version: "16.0.0", description: "#### PostgreSQL\\n\\n###### **About**\\nPostgreSQL is a powerful, open-source relational database. It is great." }]
      },
      "GET /deployment/v1/tools/supported/pg": {
        status: "success",
        data: { id: "pg", schema: { properties: { "auth.postgresPassword": { type: "string", description: "Admin password" }, "primary.persistence.size": { type: "string", default: "1Gi" } } } }
      },
      "GET /pricing/v1/public/pricing-catalog": { success: true, data: [{ instanceType: "small.m", cpuVcpu: 0.5, memoryGb: 1, currency: "USD", instanceHourRate: 0.01 }] },
      "GET /pricing/v1/costs/mtd": { success: true, data: { scope: { account_id: "acct-1" }, group_by: "project", rows: [{ group_key: PROJECT_ID, currency: "USD", total_cost: 1.5 }] } },
      "GET /pricing/v1/invoices": { success: true, data: { data: [{ id: "inv-1", period: "2026-10", total: 12, currency: "USD", account_id: "acct-1" }], total: 1, limit: 20, offset: 0 } },
      "GET /deployment/v1/dashboard/status": { status: "success", data: { running: 1, total: 1 } },
      "GET /pricing/v1/costs/forecast": { success: true, data: { currency: "USD", totals: [{ total_cost: 3 }], projection_mtd_rich: [{ projected_total: 9 }] } }
    })
  );
});

after(async () => {
  await api?.close();
});

const opts = (extra = {}) => ({ apiUrl: api.url, apiKey: API_KEY, environment: "production", ...extra });

test("default toolsets, read-only filter and secret tools hidden by default", async () => {
  const { toolNames, close } = await connect({ ...opts(), toolsets: new Set(["projects", "apps", "tools", "logs", "metrics"]) });
  const names = await toolNames();
  assert.ok(names.includes("whoami"));
  assert.ok(names.includes("list_apps"));
  assert.ok(!names.includes("list_invoices"));
  assert.ok(!names.includes("get_app_secrets"));
  assert.ok(!names.includes("get_tool_connection"));
  await close();

  const withSecrets = await connect({ ...opts(), allowSecrets: true });
  const all = await withSecrets.toolNames();
  assert.ok(all.includes("get_app_secrets"));
  assert.ok(all.includes("get_tool_connection"));
  await withSecrets.close();
});

test("whoami masks the key, proves it works and derives the account ID", async () => {
  const { call, close } = await connect(opts());
  const res = await call("whoami");
  assert.equal(res.isError, false);
  assert.equal(res.json.authenticated, true);
  assert.equal(res.json.apiKey.source, "NIMBUZ_API_KEY");
  assert.equal(res.json.apiKey.key, "nmz_0123456789ab_…");
  assert.ok(!res.text.includes("A".repeat(43)), "the key secret never appears in output");
  assert.equal(res.json.accountId, "acct-1");
  assert.equal(res.json.projects, 1);
  await close();
});

test("no key → helpful error; malformed key → error before any API call", async () => {
  const anon = await connect({ apiUrl: api.url });
  const res = await anon.call("list_projects");
  assert.equal(res.isError, true);
  assert.match(res.text, /No Nimbuz API key/);
  assert.match(res.text, /NIMBUZ_API_KEY/);
  await anon.close();

  const before = api.requests.length;
  const bad = await connect({ apiUrl: api.url, apiKey: "nbz_live_key123" });
  const res2 = await bad.call("list_projects");
  assert.equal(res2.isError, true);
  assert.match(res2.text, /does not look like an API key/);
  assert.ok(!res2.text.includes("nbz_live_key123"));
  assert.equal(api.requests.length, before);
  await bad.close();
});

test("uses the CLI's saved login and context when no env vars are set", async () => {
  const configDir = await tempConfigDir({ apiKey: API_KEY, apiUrl: api.url, project: { id: PROJECT_ID, name: "shop-api" }, environment: { id: "env-stag1", name: "staging" } });
  const { call, close } = await connect({ configDir });
  const { json } = await call("list_apps");
  assert.equal(json.project, "shop-api");
  assert.equal(json.environment, "staging");
  const listCall = api.find("GET", "/deployment/v1/deployments/list").at(-1);
  assert.equal(listCall.query.environmentId, "env-stag1");
  assert.equal(listCall.headers.origin, "http://127.0.0.1:" + new URL(api.url).port);
  await close();
});

test("ambiguous environment asks the model to choose", async () => {
  const { call, close } = await connect({ apiUrl: api.url, apiKey: API_KEY });
  const res = await call("list_apps");
  assert.equal(res.isError, true);
  assert.match(res.text, /several environments/);
  assert.match(res.text, /production, staging/);
  await close();
});

test("list_apps resolves names, adds live status and URL", async () => {
  const { call, close } = await connect(opts());
  const { json } = await call("list_apps", { project: "shop" });
  assert.equal(json.environmentId, "env-prod1");
  assert.equal(json.apps[0].name, "api");
  assert.equal(json.apps[0].status, "RUNNING");
  assert.equal(json.apps[0].url, "https://api-shop.nimbuz.app");
  const req = api.find("GET", "/deployment/v1/deployments/list").at(-1);
  assert.equal(req.headers["x-api-key"], API_KEY);
  await close();
});

test("get_app masks secrets; get_app_secrets reveals them only when enabled", async () => {
  const plain = await connect(opts());
  const { json, text } = await plain.call("get_app", { app: "api" });
  assert.equal(json.app.environment.NODE_ENV, "production");
  assert.equal(json.app.secret.DATABASE_URL, "***");
  assert.ok(!text.includes("user:pass"));
  const missing = await plain.call("get_app_secrets", { app: "api" });
  assert.equal(missing.isError, true);
  await plain.close();

  const open = await connect(opts({ allowSecrets: true }));
  const res = await open.call("get_app_secrets", { app: "api" });
  assert.equal(res.json.secrets.DATABASE_URL, "postgres://user:pass@db/shop");
  await open.close();
});

test("get_app_status and list_releases (newest first)", async () => {
  const { call, close } = await connect(opts());
  const status = await call("get_app_status", { app: "api" });
  assert.equal(status.json.status, "RUNNING");
  assert.equal(status.json.latestRelease.id, "rel-2");
  const releases = await call("list_releases", { app: "api", limit: 1 });
  assert.equal(releases.json.total, 2);
  assert.deepEqual(releases.json.releases.map((r) => r.id), ["rel-2"]);
  const req = api.find("GET", `/deployment/v1/deployments/${APP_ID}/releases`).at(-1);
  assert.equal(req.query.deploymentId, APP_ID, "the service needs deploymentId in the query string");
  await close();
});

test("get_logs: runtime logs in chronological order with filters; build logs via the latest release", async () => {
  const { call, close } = await connect(opts());
  const runtime = await call("get_logs", { name: "api", since: "1h", grep: "ERROR", lines: 50 });
  assert.equal(runtime.json.logType, "application");
  assert.deepEqual(runtime.json.lines[0], "2026-11-05T10:00:01Z listening on :3000");
  const req = api.find("POST", "/logs/v1/logs").at(-1);
  assert.equal(req.body.timeRange, "1h");
  assert.equal(req.body.keyword, "ERROR");
  assert.equal(req.body.environmentId, "env-prod1");

  const build = await call("get_logs", { name: "api", build: true });
  assert.equal(build.json.buildJob, "build-api-2");
  assert.equal(build.json.logType, "job");
  assert.match(build.json.lines.at(-1), /npm ERR!/);
  await close();
});

test("get_app_metrics returns summaries, not raw series", async () => {
  const { call, close } = await connect(opts());
  const { json } = await call("get_app_metrics", { name: "api", type: "cpu" });
  assert.equal(json.metrics[0].current, "300m");
  assert.equal(json.metrics[0].currentPercentOfLimit, 60);
  assert.equal(api.find("GET", "/metrics/v1/resources").at(-1).query.deploymentId, APP_ID);
  await close();
});

test("tools: list, get (credentials masked), catalog entry settings", async () => {
  const { call, close } = await connect(opts());
  const list = await call("list_tools");
  assert.equal(list.json.tools[0].name, "orders-db");
  assert.equal(list.json.tools[0].chart, "postgresql", "catalog id is mapped to the chart name");
  const catalog = await call("list_tool_catalog");
  assert.equal(catalog.json[0].summary, "PostgreSQL is a powerful, open-source relational database.");
  const tool = await call("get_tool", { tool: "orders" });
  assert.equal(tool.json.values["auth.postgresPassword"], "***");
  assert.equal(tool.json.values["primary.persistence.size"], "1Gi");
  const entry = await call("get_tool_catalog_entry", { chart: "postgresql" });
  assert.deepEqual(entry.json.settings.map((s) => s.key), ["auth.postgresPassword", "primary.persistence.size"]);
  await close();
});

test("billing discovers the account ID from the costs API; pricing works without auth", async () => {
  const { call, close } = await connect(opts());
  const mtd = await call("get_month_to_date_cost");
  assert.equal(mtd.json.rows[0].group, "shop-api");
  assert.equal(api.find("GET", "/pricing/v1/costs/mtd").at(-1).query.account_id, "acct-1");
  const invoices = await call("list_invoices");
  assert.equal(invoices.json.invoices[0].id, "inv-1");
  const limits = await call("get_account_limits");
  assert.equal(limits.isError, false);
  assert.equal(limits.json.max_projects, 3);
  await close();

  const anon = await connect({ apiUrl: api.url });
  const pricing = await anon.call("get_pricing_catalog");
  assert.equal(pricing.isError, false);
  assert.equal(pricing.json[0].approxPerMonth, 7.3);
  assert.equal(pricing.json[0].vcpu, 0.5);
  assert.equal(api.find("GET", "/pricing/v1/public/pricing-catalog").at(-1).headers.authorization, undefined);
  await anon.close();
});

test("get_environment parses {allocatedLimits, usedResources} quotas and numeric limits", async () => {
  const quotaApi = await mockApi(
    baseRoutes({
      "GET /project/v1/environments": (req) =>
        req.query.id
          ? { status: "success", data: { id: req.query.id, name: "production", cpuMaxUserLimit: "10", resourceQuotas: { allocatedLimits: { cpu: "10", memory: "20Gi" }, usedResources: { cpu: "48m", memory: "500Mi" } } } }
          : { status: "success", data: [{ id: "env-prod1", name: "production" }] }
    })
  );
  const { call, close } = await connect({ apiUrl: quotaApi.url, apiKey: API_KEY });
  const { json } = await call("get_environment");
  assert.equal(json.limits.cpuMaxUserLimit, 10);
  assert.deepEqual(json.quotas, [
    { resource: "cpu", used: "48m", limit: "10" },
    { resource: "memory", used: "500Mi", limit: "20Gi" }
  ]);
  const usage = await call("get_environment_usage");
  assert.equal(usage.json.quotas.length, 2, "falls back to the environment's quotas when the usage endpoint is missing");
  await close();
  await quotaApi.close();
});

test("get_status combines counts, apps, tools and forecast", async () => {
  const { call, close } = await connect(opts());
  const { json } = await call("get_status");
  assert.equal(json.workloads.running, 1);
  assert.equal(json.apps[0].name, "api");
  assert.equal(json.tools[0].name, "orders-db");
  assert.equal(json.accountSpend.projectedThisMonth, 9);
  await close();
});

test("API errors are returned as tool errors with code and hint", async () => {
  const failing = await mockApi({
    "GET /project/v1/projects": [403, { status: "error", error: { errorCode: "CASDOOR_AUTHORIZATION_FAILED", message: "Access denied" } }]
  });
  const { call, close } = await connect({ apiUrl: failing.url, apiKey: API_KEY });
  const res = await call("list_projects");
  assert.equal(res.isError, true);
  assert.match(res.text, /Access denied/);
  assert.match(res.text, /CASDOOR_AUTHORIZATION_FAILED/);
  assert.match(res.text, /permission/);
  await close();
  await failing.close();
});

test("the key goes in X-API-Key; NIMBUZ_ACCOUNT_ID overrides the derived account", async () => {
  const { call, close } = await connect(opts({ accountId: "acct-9" }));
  const res = await call("list_invoices");
  assert.equal(res.isError, false);
  const req = api.find("GET", "/pricing/v1/invoices").at(-1);
  assert.equal(req.headers["x-api-key"], API_KEY);
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.query.account_id, "acct-9");
  await close();
});

test("gateway API key errors come back with their code and a hint", async () => {
  const denied = await mockApi({
    "GET /project/v1/projects": [403, { status: "error", data: { errorCode: "API_KEY_ENDPOINT_NOT_ALLOWED", errorMessage: "This API key is not allowed to call this endpoint" } }]
  });
  const { call, close } = await connect({ apiUrl: denied.url, apiKey: API_KEY });
  const res = await call("list_projects");
  assert.equal(res.isError, true);
  assert.match(res.text, /API_KEY_ENDPOINT_NOT_ALLOWED/);
  assert.match(res.text, /allow-list/);
  await close();
  await denied.close();
});

