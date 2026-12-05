// Apps (deployments) and tools: status, URLs, releases, and slim views for the model.
import { unwrap } from "./client.js";
import { redact } from "./redact.js";
import { compact, newestFirst, pick, sleep, statusClass } from "./util.js";

export function appUrl(app) {
  const domain = app?.network?.customDomains?.[0] || app?.network?.appIngressDomain || app?.appIngressDomain || app?.domain;
  if (!domain) return undefined;
  return /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
}

/** Prefers the status engine's live state over the (often stale) stored status. */
export function appStatus(app) {
  const live = app?.liveStatus;
  if (live && !/^unknown$/i.test(live)) return live;
  return app?.status || app?.releaseStatus || app?.deploymentStatus;
}

/**
 * Reads one snapshot from the status engine for the given workloads.
 * Returns Map(id -> {status, reasonCode, statusReason}). Never throws.
 */
export async function liveStatuses(session, scope, ids, type = "application") {
  const map = new Map();
  const list = ids.filter(Boolean);
  if (!list.length) return map;
  try {
    const data = await session.api.streamFirst("statusengine/workloads", {
      query: { environmentId: scope.environmentId, workloadIds: list.join(","), type, interval: 5 },
      timeoutMs: session.options.liveStatusTimeoutMs ?? 8000
    });
    for (const w of Array.isArray(data?.data) ? data.data : []) map.set(w.workloadId || w.deploymentId || w.id, w);
  } catch {
    /* live status is best effort */
  }
  return map;
}

/** Annotates workloads in place with liveStatus/statusReason/reasonCode. */
export async function withLiveStatus(session, scope, items, type = "application") {
  const live = await liveStatuses(session, scope, items.map((item) => item.id || item.deploymentId), type);
  for (const item of items) {
    const entry = live.get(item.id || item.deploymentId);
    if (entry) {
      item.liveStatus = entry.status;
      item.statusReason = entry.statusReason;
      item.reasonCode = entry.reasonCode;
    }
  }
  return items;
}

export async function fetchDeployment(session, scope, deploymentId) {
  return unwrap(await session.api.get("deployment/v1/deployments", { query: { deploymentId, projectId: scope.projectId, environmentId: scope.environmentId } }));
}

/**
 * Lists an app's releases, newest first. Returns { releases, total }.
 * The service reads `deploymentId` from the query string, not the path: without it,
 * every app reports zero releases.
 */
export async function fetchReleases(session, deploymentId, { limit = 10, page = 1 } = {}) {
  const body = unwrap(await session.api.get(`deployment/v1/deployments/${deploymentId}/releases`, { query: { deploymentId, page, limit } }));
  const list = body?.releases?.releases ?? body?.releases ?? body;
  const releases = newestFirst(Array.isArray(list) ? list : []);
  return { releases, total: body?.pagination?.total ?? body?.releases?.pagination?.total ?? releases.length };
}

export function slimRelease(release) {
  const gitUrl = release.sourceCode?.gitUrl;
  return compact({
    id: release.id ?? release.releaseId,
    number: release.releaseNumber ?? release.version,
    status: release.status ?? release.releaseStatus,
    jobName: release.jobName || release.buildJobName || release.job?.name,
    source: gitUrl || (release.sourceCode?.type === "file" ? "archive" : undefined),
    commit: release.commitId ?? release.commit ?? release.commitSha,
    message: release.commitMessage ?? release.message,
    imageTag: release.imageTag,
    trigger: release.trigger ?? release.triggeredBy,
    createdAt: release.createdAt,
    buildStartedAt: release.buildStartedAt,
    finishedAt: release.finishedAt ?? release.completedAt
  });
}

/** Compact app row for lists. */
export function slimApp(app) {
  return compact({
    id: app.id || app.deploymentId,
    name: app.name,
    status: appStatus(app),
    storedStatus: app.liveStatus && app.status !== appStatus(app) ? app.status : undefined,
    statusReason: app.statusReason,
    url: appUrl(app),
    instanceType: app.application?.instanceType,
    replicas: app.hpa?.hpaEnabled ? `${app.hpa.hpaMinReplicas}-${app.hpa.hpaMaxReplicas} (autoscale)` : app.application?.replicas,
    source: app.sourceCode?.gitUrl || (app.sourceCode?.type === "file" ? "archive" : undefined),
    updatedAt: app.updatedAt
  });
}

/** Full app view with secrets masked (unless allowSecrets is passed). */
export function appDetail(app, { showSecrets = false } = {}) {
  const view = {
    ...pick(app, ["id", "name", "projectId", "environmentId", "status", "releaseStatus", "createdAt", "updatedAt"]),
    liveStatus: app.liveStatus,
    statusReason: app.statusReason,
    url: appUrl(app),
    sourceCode: app.sourceCode,
    application: app.application,
    network: app.network,
    hpa: app.hpa,
    config: app.config?.name || app.config?.path ? pick(app.config, ["name", "path"]) : undefined,
    environment: app.environment,
    secret: app.secret ?? app.secrets
  };
  const clean = compact(view);
  return showSecrets ? clean : redact(clean);
}

/**
 * @param {object} tool installed tool record
 * @param {Map<string, string>} [chartNames] catalog id → chart name (installed tools only carry the id)
 */
export function slimTool(tool, chartNames) {
  return compact({
    id: tool.id,
    name: tool.name,
    chart: tool.chart ?? chartNames?.get(tool.supportedToolsId) ?? tool.supportedToolsId,
    status: appStatus(tool),
    statusReason: tool.statusReason,
    instanceType: tool.instanceType,
    privateHost: tool.privateHost,
    publicHost: tool.publicHost,
    public: tool.expose,
    ports: Array.isArray(tool.ports) && tool.ports.length ? tool.ports : undefined,
    customDomains: tool.customDomains?.length ? tool.customDomains : undefined,
    updatedAt: tool.updatedAt
  });
}

/** Installed values come either as `values` or as `schema[key].value`. */
export function flatToolValues(details) {
  if (details?.values && typeof details.values === "object") return details.values;
  const schema = details?.schema ?? details?.config;
  if (!schema || typeof schema !== "object") return undefined;
  const result = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field && typeof field === "object" && "value" in field) result[key] = field.value;
  }
  return Object.keys(result).length ? result : undefined;
}


/**
 * Polls an app until its rollout settles or `timeoutMs` passes. Never throws on timeout:
 * returns { done, status, app } so the model can report progress and check again later.
 * `target` is "running" (create/update/redeploy/start) or "stopped".
 */
export async function waitForDeployment(session, scope, deploymentId, { timeoutMs, target = "running", graceMs = 60_000, intervalMs, onProgress, signal } = {}) {
  const started = Date.now();
  const interval = intervalMs ?? session.options.pollIntervalMs ?? 4000;
  let initial;
  let sawProgress = false;
  let last;
  for (;;) {
    const app = await fetchDeployment(session, scope, deploymentId);
    const recordStatus = app?.status;
    await withLiveStatus(session, scope, [app]);
    // While a build runs the old pods may still report RUNNING; trust the record then.
    const building = /build|queue|pending|initiat/i.test(recordStatus ?? "");
    const status = (building ? recordStatus : appStatus(app)) ?? "unknown";
    const kind = statusClass(status);
    if (kind === "progress") sawProgress = true;
    initial ??= status;
    const elapsed = Date.now() - started;
    const settled = sawProgress || status !== initial || elapsed > graceMs;
    const stopped = /^(stopped|paused|suspended)$/i.test(status);
    if (status !== last) {
      onProgress?.(`${app?.name ?? "app"}: ${status}`);
      last = status;
    }
    if (kind === "error" && settled) return { done: true, failed: true, status, reason: app?.statusReason, app };
    if (target === "stopped" && stopped) return { done: true, status, app };
    if (target === "running" && kind === "ok" && !stopped && settled) return { done: true, status, app };
    if (elapsed + interval > timeoutMs) return { done: false, status, reason: app?.statusReason, app };
    await sleep(interval, signal);
  }
}
