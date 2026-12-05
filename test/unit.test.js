import assert from "node:assert/strict";
import { test } from "node:test";

import { extractError, maskApiKey, portalOrigin } from "../src/core/client.js";
import { loadCliProfile } from "../src/core/config.js";
import { errorText } from "../src/core/errors.js";
import { summarizeMetric, toResult } from "../src/core/format.js";
import { redact, redactText } from "../src/core/redact.js";
import { matchByName } from "../src/core/session.js";
import { parseDuration, parseTime } from "../src/core/util.js";
import { appStatus, appUrl } from "../src/core/workloads.js";
import { parseToolsets } from "../src/options.js";
import { isNewestFirst } from "../src/tools/logs.js";
import { API_KEY, tempConfigDir } from "./helpers.js";

test("portalOrigin maps api.<domain> to app.<domain>", () => {
  assert.equal(portalOrigin("https://api.nimbuz.tech"), "https://app.nimbuz.tech");
  assert.equal(portalOrigin("https://api.dev.nimbuz.tech/"), "https://app.dev.nimbuz.tech");
  assert.equal(portalOrigin("http://localhost:8080"), "http://localhost:8080");
});

test("extractError handles the services' error shapes", () => {
  assert.deepEqual(extractError({ status: "error", error: { code: "DEPLOYMENT_NOT_FOUND", message: "Nope" } }, 404), { message: "Nope", code: "DEPLOYMENT_NOT_FOUND", details: [] });
  assert.equal(extractError({ status: "Error", message: "Validation Error", details: ["Name too short"] }, 400).message, "Name too short");
  assert.equal(extractError({ status: "error", data: { errorMessage: "Invalid token" } }, 401).message, "Invalid token");
  assert.equal(extractError("<html>bad gateway</html>", 502).message, undefined);
  assert.equal(extractError(null, 500).message, undefined);
  assert.equal(extractError({ status: "error", data: { errorCode: "API_KEY_RATE_LIMITED", errorMessage: "Too many" } }, 429).code, "API_KEY_RATE_LIMITED");
});

test("maskApiKey keeps only the public lookup id", () => {
  assert.equal(maskApiKey(API_KEY), "nmz_0123456789ab_…");
  assert.equal(maskApiKey("something-else"), "***");
  assert.equal(maskApiKey(undefined), null);
});

test("redact masks secret maps and sensitive keys, keeps the rest", () => {
  const out = redact({
    name: "api",
    environment: { NODE_ENV: "production", API_KEY: "abc" },
    secret: { DATABASE_URL: "postgres://u:p@h/db", OTHER: "x" },
    values: { "auth.postgresPassword": "pw", "persistence.size": "1Gi", "auth.enabled": true },
    schema: { "auth.rootPassword": { value: "pw2", type: "string" } }
  });
  assert.equal(out.name, "api");
  assert.equal(out.environment.NODE_ENV, "production");
  assert.equal(out.environment.API_KEY, "***");
  assert.deepEqual(out.secret, { DATABASE_URL: "***", OTHER: "***" });
  assert.equal(out.values["auth.postgresPassword"], "***");
  assert.equal(out.values["persistence.size"], "1Gi");
  assert.equal(out.values["auth.enabled"], true);
  assert.equal(out.schema["auth.rootPassword"].value, "***");
  assert.match(redactText('{"password":"hunter2","secret":{"A":"b"}}'), /"password":"\*\*\*".*"A":"\*\*\*"/);
});

test("matchByName: id, exact, unique prefix, ambiguity and not-found hints", () => {
  const items = [
    { id: "1", name: "api" },
    { id: "2", name: "api-worker" },
    { id: "3", name: "web" }
  ];
  assert.equal(matchByName(items, "3", { kind: "app" }).name, "web");
  assert.equal(matchByName(items, "API", { kind: "app" }).id, "1");
  assert.equal(matchByName(items, "we", { kind: "app" }).id, "3");
  assert.equal(matchByName(items, "api-", { kind: "app" }).name, "api-worker");
  assert.throws(() => matchByName(items, "db", { kind: "app" }), /No app named/);
  assert.throws(() => matchByName([{ id: "a", name: "api-1" }, { id: "b", name: "api-2" }], "api", { kind: "app" }), /matches several apps/);
  try {
    matchByName(items, "nope", { kind: "app" });
  } catch (error) {
    assert.match(error.hint, /api, api-worker, web/);
  }
});

test("durations and times", () => {
  assert.equal(parseDuration("15m"), 900_000);
  assert.equal(parseDuration("7d"), 604_800_000);
  assert.throws(() => parseDuration("soon"), /Invalid/);
  const t = parseTime("1h");
  assert.ok(Math.abs(Date.now() - 3_600_000 - t.getTime()) < 2000);
  assert.equal(parseTime("2026-11-05T08:00:00Z").toISOString(), "2026-11-05T08:00:00.000Z");
  assert.equal(parseTime(undefined), undefined);
});

test("summarizeMetric turns a Prometheus matrix into readable numbers", () => {
  const matrix = (values) => ({ data: { result: [{ values: values.map((v, i) => [i, String(v)]) }] } });
  const cpu = summarizeMetric("cpu", { usageRange: matrix([100, 200, 300]), request: matrix([250]), limit: matrix([500]) });
  assert.equal(cpu.current, "300m");
  assert.equal(cpu.avg, "200m");
  assert.equal(cpu.max, "300m");
  assert.equal(cpu.limit, "500m");
  assert.equal(cpu.currentPercentOfLimit, 60);
  const mem = summarizeMetric("memory", { usageRange: matrix([512 * 1024 * 1024]), limit: matrix([1024 * 1024 * 1024]) });
  assert.equal(mem.current, "512.0 MiB");
  assert.equal(mem.limit, "1.0 GiB");
  assert.equal(summarizeMetric("cpu", {}).data, "no data in this window");
});

test("toResult truncates very long output with a hint", () => {
  const result = toResult({ lines: Array.from({ length: 5000 }, (_, i) => `line ${i}`) }, { maxChars: 1000 });
  assert.ok(result.content[0].text.length < 1300);
  assert.match(result.content[0].text, /truncated/);
});

test("errorText includes code, status and hint", () => {
  const text = errorText(Object.assign(new Error("Denied"), { code: "X", status: 403, hint: "Ask an admin" }));
  assert.match(text, /Denied/);
  assert.match(text, /Code: X/);
  assert.match(text, /HTTP status: 403/);
  assert.match(text, /Hint: Ask an admin/);
});

test("app status prefers the live status; URL from the ingress domain", () => {
  assert.equal(appStatus({ status: "SUCCESS", liveStatus: "CRASHLOOP" }), "CRASHLOOP");
  assert.equal(appStatus({ status: "SUCCESS", liveStatus: "unknown" }), "SUCCESS");
  assert.equal(appUrl({ network: { appIngressDomain: "a.nimbuz.app" } }), "https://a.nimbuz.app");
  assert.equal(appUrl({ network: { customDomains: ["shop.acme.com"], appIngressDomain: "a.nimbuz.app" } }), "https://shop.acme.com");
});

test("toolsets parsing", () => {
  assert.deepEqual([...parseToolsets("")], ["projects", "apps", "tools", "logs", "metrics"]);
  assert.equal(parseToolsets("all").size, 9);
  assert.deepEqual([...parseToolsets("apps, billing")], ["apps", "billing"]);
  assert.ok(parseToolsets("default,billing").has("billing"));
  assert.throws(() => parseToolsets("nope"), /Unknown toolset/);
});

test("log order detection", () => {
  assert.equal(isNewestFirst(["2026-11-05T10:00:05Z b", "2026-11-05T10:00:01Z a"]), true);
  assert.equal(isNewestFirst(["2026-11-05T10:00:01Z a", "2026-11-05T10:00:05Z b"]), false);
  assert.equal(isNewestFirst(["2026-11-05T10:00:01Z a", "2026-11-05T10:00:01Z b"]), null, "ties are ambiguous");
});

test("loadCliProfile reads the CLI's v2 config and ignores a missing file", async () => {
  assert.deepEqual(loadCliProfile({ dir: await tempConfigDir() }), {});
  const dir = await tempConfigDir({ apiKey: API_KEY, project: { id: "p", name: "shop-api" } });
  assert.equal(loadCliProfile({ dir }).project.name, "shop-api");
});

test("server.json (MCP Registry entry) matches package.json", async () => {
  const { readFile } = await import("node:fs/promises");
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const server = JSON.parse(await readFile(new URL("../server.json", import.meta.url), "utf8"));
  assert.equal(server.name, pkg.mcpName, "the registry checks mcpName in the npm package");
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0].identifier, pkg.name);
  assert.equal(server.packages[0].version, pkg.version);
  assert.ok(server.description.length <= 100, "the registry limits descriptions to 100 characters");
  assert.equal(pkg.repository.url, "git+https://github.com/nimbuz-tech/nimbuz-mcp.git", "npm trusted publishing needs the exact repo");
});

test("docs/TOOLS.md is up to date (run `npm run docs`)", async () => {
  const { readFile } = await import("node:fs/promises");
  const { renderToolsDoc } = await import("../scripts/gen-docs.js");
  const committed = await readFile(new URL("../docs/TOOLS.md", import.meta.url), "utf8");
  assert.equal(committed, await renderToolsDoc());
});
