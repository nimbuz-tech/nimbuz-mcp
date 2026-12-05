// End-to-end tests of the mutating tools against a mock API.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { API_KEY, APP_ID, PROJECT_ID, baseRoutes, connect, mockApi, sse } from "./helpers.js";

let api;
let polls = 0;

const deployment = (status) => ({
  id: APP_ID,
  name: "api",
  status,
  application: { instanceType: "small.m", replicas: 1, startCommand: "npm start" },
  network: { port: 3000, appIngressDomain: "api-shop.nimbuz.app" },
  environment: { NODE_ENV: "production", OLD: "x" },
  secret: { DATABASE_URL: "postgres://user:pass@db/shop" },
  sourceCode: { type: "vcs", gitUrl: "https://github.com/acme/shop-api.git -b main", folderPath: "", dockerFileName: "", vcsAutoDeploy: false }
});

before(async () => {
  api = await mockApi(
    baseRoutes({
      // First poll: still building; afterwards: done.
      "GET /deployment/v1/deployments": () => ({ status: "success", data: deployment(polls++ === 0 ? "BUILDING" : "SUCCESS") }),
      "POST /deployment/v1/deployments": (req) => ({ status: "success", data: { id: APP_ID, name: req.body.name, status: "Pending" } }),
      [`PUT /deployment/v1/deployments/${APP_ID}`]: { status: "success", data: {} },
      "DELETE /deployment/v1/deployments": { status: "success" },
      "GET /statusengine/workloads": sse({ data: [{ workloadId: APP_ID, status: "RUNNING" }] }),
      "POST /project/v1/projects": (req) => ({ status: "success", data: { id: "p-new", name: req.body.name, environment: { id: "env-new1", name: req.body.envName } } }),
      [`DELETE /project/v1/projects/${PROJECT_ID}`]: { status: "success" },
      "PUT /project/v1/environments": { status: "success", data: {} },
      "GET /project/v1/environments": (req) =>
        req.query.id
          ? { status: "success", data: { id: req.query.id, name: "production", cpuMaxUserLimit: "4", cpuMaxPlatformLimit: "8", memoryMaxPlatformLimit: "16", pvcStorageMaxUserLimit: "10", pvcStorageMaxPlatformLimit: "50" } }
          : { status: "success", data: [{ id: "env-prod1", name: "production" }] },
      "GET /deployment/v1/tools/supported": { status: "success", data: [{ id: "pg", name: "PostgreSQL", chart: "postgresql", version: "16.0.0" }] },
      "GET /deployment/v1/tools/supported/pg": {
        status: "success",
        data: { id: "pg", chart: "postgresql", version: "16.0.0", schema: { properties: { "auth.postgresPassword": { type: "string", required: true }, "primary.persistence.size": { type: "string", default: "1Gi" } } } }
      },
      "GET /deployment/v1/tools/installed": { status: "success", data: [] },
      "POST /deployment/v1/tools": { status: "success", data: {} },
      "POST /deployment/v1/endpoints": (req) => ({ status: "success", data: { domains: [{ host: req.body.customDnsHost, status: "PENDING", dns: [{ type: "CNAME", value: "ingress.nimbuz.app" }] }] } }),
      "POST /llmgateway/v1/llms": { status: "success", data: { id: "llm-1", apiKey: "sk-nimbuz-abcdef1234567890" } },
      "POST /deployment/v1/cronjobs": { status: "success", data: { id: "cron-1" } }
    })
  );
});

after(async () => {
  await api?.close();
});

const opts = (extra = {}) => ({ apiUrl: api.url, apiKey: API_KEY, environment: "production", pollIntervalMs: 10, ...extra });
const last = (method, path) => api.find(method, path).at(-1);

test("read-only mode hides every write tool; rotate_ai_key needs secrets", async () => {
  const ro = await connect(opts({ readOnly: true }));
  const roNames = await ro.toolNames();
  assert.ok(!roNames.some((name) => /^(create|update|delete|install|set|control|expose|add|remove|revoke)_/.test(name)));
  await ro.close();

  const rw = await connect(opts());
  const { tools } = await rw.client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.equal(byName.delete_app.annotations.destructiveHint, true);
  assert.equal(byName.create_app.annotations.readOnlyHint, false);
  assert.ok(!byName.rotate_ai_key);
  await rw.close();
});

test("create_app normalizes the repo, applies defaults and waits for the rollout", async () => {
  polls = 0;
  const { call, close } = await connect(opts());
  const res = await call("create_app", { name: "web", repo: "acme/web", env: { A: "1" }, secrets: { TOKEN: "t0p" }, waitSeconds: 5 });
  assert.equal(res.isError, false, res.text);
  const body = last("POST", "/deployment/v1/deployments").body;
  assert.equal(body.sourceCode.gitUrl, "https://github.com/acme/web.git -b main");
  assert.deepEqual(body.application, { instanceType: "small.m", replicas: 1 });
  assert.equal(body.network.port, 80);
  assert.deepEqual(body.secret, { TOKEN: "t0p" });
  assert.equal(res.json.finished, true);
  assert.equal(res.json.status, "RUNNING");
  assert.ok(!res.text.includes("t0p"));

  const bad = await call("create_app", { name: "Web_App", repo: "acme/web" });
  assert.equal(bad.isError, true);
  const dup = await call("create_app", { name: "api", repo: "acme/web" });
  assert.match(dup.text, /already exists/);
  await close();
});

test("update_app merges with the current settings; set_app_variables keeps untouched keys", async () => {
  const { call, close } = await connect(opts());
  const res = await call("update_app", { app: "api", instance: "medium.m", healthPath: "/health" });
  assert.equal(res.isError, false, res.text);
  let body = last("PUT", `/deployment/v1/deployments/${APP_ID}`).body;
  assert.deepEqual(body.application, { replicas: 1, instanceType: "medium.m", startCommand: "npm start" });
  assert.deepEqual(body.network, { port: 3000, healthEndpoint: "/health" });
  assert.equal(body.sourceCode, undefined);

  const vars = await call("set_app_variables", { app: "api", env: { LOG: "debug" }, secrets: { STRIPE: "sk_live_x" }, unset: ["OLD", "NOPE"] });
  assert.equal(vars.isError, false, vars.text);
  body = last("PUT", `/deployment/v1/deployments/${APP_ID}`).body;
  assert.deepEqual(body.environment, { NODE_ENV: "production", LOG: "debug" });
  assert.deepEqual(body.secret, { DATABASE_URL: "postgres://user:pass@db/shop", STRIPE: "sk_live_x" });
  assert.deepEqual(vars.json.removed, ["OLD"]);
  assert.deepEqual(vars.json.notSet, ["NOPE"]);
  assert.ok(!vars.text.includes("sk_live_x") && !vars.text.includes("user:pass"));

  const nothing = await call("update_app", { app: "api" });
  assert.match(nothing.text, /Nothing to update/);
  await close();
});

test("control_app and redeploy_app send the right actions", async () => {
  const { call, close } = await connect(opts());
  await call("control_app", { app: "api", action: "stop" });
  assert.equal(last("PUT", `/deployment/v1/deployments/${APP_ID}`).body.action, "pause");
  await call("redeploy_app", { app: "api", branch: "release" });
  const body = last("PUT", `/deployment/v1/deployments/${APP_ID}`).body;
  assert.equal(body.sourceCode.gitUrl, "https://github.com/acme/shop-api.git -b release");
  await close();
});

test("destructive tools require confirm to match the name", async () => {
  const { call, close } = await connect(opts());
  const refused = await call("delete_app", { app: "api", confirm: "yes" });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /CONFIRMATION_REQUIRED/);
  assert.equal(api.find("DELETE", "/deployment/v1/deployments").length, 0);

  const ok = await call("delete_app", { app: "api", confirm: "api" });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(last("DELETE", "/deployment/v1/deployments").query.deploymentId, APP_ID);

  const project = await call("delete_project", { project: "shop-api", confirm: "shop-api" });
  assert.equal(project.isError, false, project.text);
  await close();
});

test("create_project and update_environment (full replace, platform max enforced)", async () => {
  const { call, close } = await connect(opts());
  const created = await call("create_project", { name: "blog" });
  assert.equal(last("POST", "/project/v1/projects").body.envName, "production");
  assert.equal(created.json.environment.name, "production");

  const res = await call("update_environment", { cpu: 6 });
  assert.equal(res.isError, false, res.text);
  assert.deepEqual(last("PUT", "/project/v1/environments").body, {
    id: "env-prod1",
    projectId: PROJECT_ID,
    name: "production",
    cpuMaxUserLimit: 6,
    memoryMaxUserLimit: 16,
    pvcStorageMaxUserLimit: 10
  });
  const tooBig = await call("update_environment", { cpu: 9 });
  assert.match(tooBig.text, /platform maximum 8/);
  await close();
});

test("install_tool validates name and required settings", async () => {
  const { call, close } = await connect(opts());
  const named = await call("install_tool", { chart: "postgresql", name: "orders-postgresql" });
  assert.match(named.text, /must not contain the chart name/);
  const missing = await call("install_tool", { chart: "postgresql", name: "orders-db" });
  assert.match(missing.text, /auth.postgresPassword/);
  const unknown = await call("install_tool", { chart: "postgresql", name: "orders-db", values: { nope: 1 } });
  assert.match(unknown.text, /Unknown setting/);
  const ok = await call("install_tool", { chart: "postgresql", name: "orders-db", values: { "auth.postgresPassword": "pw-123456" } });
  assert.equal(ok.isError, false, ok.text);
  const body = last("POST", "/deployment/v1/tools").body;
  assert.equal(body.chart, "postgresql");
  assert.equal(body.version, "16.0.0");
  assert.equal(body.exposePublicly, false);
  assert.ok(!ok.text.includes("pw-123456"));
  await close();
});

test("domains, AI endpoints and cron jobs", async () => {
  const { call, close } = await connect(opts());
  const domain = await call("add_custom_domain", { name: "api", host: "https://Shop.Example.com/" });
  assert.equal(last("POST", "/deployment/v1/endpoints").body.customDnsHost, "shop.example.com");
  assert.equal(domain.json.domain.dnsRecords[0].type, "CNAME");

  const ai = await call("create_ai_endpoint", { name: "chat", model: "gpt-4o-mini" });
  assert.equal(last("POST", "/llmgateway/v1/llms").body.envId, "env-prod1");
  assert.ok(!ai.text.includes("abcdef1234567890"), "the key is hidden without secrets");
  assert.match(ai.json.note, /not shown/);

  const cron = await call("create_cronjob", { name: "nightly", schedule: "0 2 * * *", repo: "https://gitlab.com/acme/jobs" });
  assert.equal(cron.isError, false, cron.text);
  const body = last("POST", "/deployment/v1/cronjobs").body;
  assert.equal(body.sourceCode.gitUrl, "https://gitlab.com/acme/jobs.git -b main");
  assert.equal(body.application.replicas, "1");
  const badCron = await call("create_cronjob", { name: "nightly", schedule: "daily", repo: "acme/jobs" });
  assert.match(badCron.text, /cron expression/);
  await close();

  const withSecrets = await connect(opts({ allowSecrets: true }));
  const shown = await withSecrets.call("create_ai_endpoint", { name: "chat2", model: "gpt-4o-mini" });
  assert.equal(shown.json.apiKey, "sk-nimbuz-abcdef1234567890");
  await withSecrets.close();
});

test("prompts are listed; deploy_app only when writes are enabled", async () => {
  const rw = await connect(opts());
  const names = (await rw.client.listPrompts()).prompts.map((p) => p.name).sort();
  assert.deepEqual(names, ["cost_report", "deploy_app", "diagnose_app"]);
  const prompt = await rw.client.getPrompt({ name: "diagnose_app", arguments: { app: "api" } });
  assert.match(prompt.messages[0].content.text, /"api"/);
  await rw.close();
  const ro = await connect(opts({ readOnly: true }));
  assert.ok(!(await ro.client.listPrompts()).prompts.some((p) => p.name === "deploy_app"));
  await ro.close();
});
