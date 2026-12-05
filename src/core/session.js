// A Session is created for every tool call: it reads the current API key, builds the API
// client and resolves project / environment / workload names to IDs.
import { API_KEY_PATTERN, ApiClient, maskApiKey, unwrap } from "./client.js";
import { DEFAULT_API_URL, loadCliProfile, resolveApiUrl } from "./config.js";
import { AuthError, NotFoundError, ToolError } from "./errors.js";
import { asArray, isEnvId, isUuid } from "./util.js";

/** Finds one item by id, exact name (case-insensitive), or unique prefix. */
export function matchByName(items, query, { kind, idKeys = ["id"], nameKeys = ["name"] } = {}) {
  const value = String(query ?? "").trim();
  const lower = value.toLowerCase();
  const idOf = (item) => idKeys.map((key) => item?.[key]).find(Boolean);
  const nameOf = (item) => nameKeys.map((key) => item?.[key]).find(Boolean) ?? "";

  const byId = items.find((item) => String(idOf(item)) === value);
  if (byId) return byId;
  const exact = items.filter((item) => String(nameOf(item)).toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const partial = exact.length ? exact : items.filter((item) => String(nameOf(item)).toLowerCase().startsWith(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new ToolError(`"${value}" matches several ${kind}s: ${partial.map(nameOf).join(", ")}.`, { hint: "Use the exact name or ID." });
  }
  const names = items.map(nameOf).filter(Boolean);
  throw new NotFoundError(`No ${kind} named "${value}".`, {
    hint: names.length ? `Available ${kind}s: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ", …" : ""}` : `There are no ${kind}s here.`
  });
}

export class Session {
  /**
   * @param {object} options server options (see src/options.js)
   */
  constructor(options) {
    this.options = options;
    this.profile = loadCliProfile({ dir: options.configDir, profile: options.profile });
    // NIMBUZ_API_KEY wins over the key saved by `nimbuz login` (same order as the CLI).
    this.apiKey = options.apiKey || this.profile.apiKey || null;
    this.apiUrl = resolveApiUrl(options.apiUrl) || resolveApiUrl(this.profile.apiUrl) || DEFAULT_API_URL;
    this.cache = new Map();
    this.api = new ApiClient({ baseUrl: this.apiUrl, apiKey: this.apiKey, userAgent: options.userAgent, log: options.log });
  }

  /** Throws a helpful error unless an API key is configured. */
  requireAuth() {
    if (!this.apiKey) throw new AuthError("No Nimbuz API key.");
    if (!API_KEY_PATTERN.test(this.apiKey)) {
      throw new AuthError(`The Nimbuz API key (${this.keySource}) does not look like an API key (nmz_<12 hex>_<secret>).`);
    }
  }

  get keySource() {
    if (this.options.apiKey) return "NIMBUZ_API_KEY";
    return this.profile.apiKey ? "nimbuz CLI login" : "none";
  }

  get keyInfo() {
    return { source: this.keySource, key: maskApiKey(this.apiKey) };
  }

  /** NIMBUZ_ACCOUNT_ID, the one saved by `nimbuz login`, or null. */
  get configuredAccountId() {
    return this.options.accountId || this.profile.accountId || null;
  }

  /**
   * Account ID: configured, else discovered like `nimbuz login` does. The costs API scopes a call
   * without account_id to the key's own account and echoes it back; projects carry account_id
   * only for some callers. Best effort: null when neither works (e.g. a key without billing access).
   */
  async accountId() {
    if (this.configuredAccountId) return this.configuredAccountId;
    return this.memo("accountId", async () => {
      const body = await this.api.get("pricing/v1/costs/mtd", { query: { group_by: "project" } }).catch(() => null);
      const scoped = body?.data?.scope?.account_id ?? body?.scope?.account_id;
      if (scoped) return scoped;
      const projects = await this.listProjects().catch(() => []);
      const ids = new Set(projects.map((p) => p.account_id ?? p.accountId).filter(Boolean));
      return ids.size === 1 ? [...ids][0] : null;
    });
  }

  async requireAccountId() {
    const accountId = await this.accountId();
    if (!accountId) {
      throw new ToolError("Could not determine the Nimbuz account ID.", {
        hint: "Run `nimbuz login --account <id>` in a terminal, or set NIMBUZ_ACCOUNT_ID for this MCP server."
      });
    }
    return accountId;
  }

  memo(key, fn) {
    if (!this.cache.has(key)) this.cache.set(key, Promise.resolve().then(fn));
    return this.cache.get(key);
  }

  // ───────────── Lists ─────────────

  listProjects() {
    return this.memo("projects", async () => asArray(unwrap(await this.api.get("project/v1/projects")), "projects"));
  }

  listEnvironments(projectId) {
    return this.memo(`envs:${projectId}`, async () => asArray(unwrap(await this.api.get("project/v1/environments", { query: { projectId } })), "environments"));
  }

  listApps(scope) {
    return this.memo(`apps:${scope.environmentId}`, async () =>
      asArray(unwrap(await this.api.get("deployment/v1/deployments/list", { query: { projectId: scope.projectId, environmentId: scope.environmentId } })), "deployments")
    );
  }

  listTools(scope) {
    return this.memo(`tools:${scope.environmentId}`, async () =>
      asArray(unwrap(await this.api.get("deployment/v1/tools/installed", { query: { projectId: scope.projectId, environmentId: scope.environmentId } })), "tools")
    );
  }

  listCatalog() {
    return this.memo("catalog", async () => asArray(unwrap(await this.api.get("deployment/v1/tools/supported")), "tools"));
  }

  /** Map of catalog id → chart name; installed tools only carry the catalog id. Never throws. */
  async chartNames() {
    try {
      return new Map((await this.listCatalog()).map((entry) => [entry.id, entry.chart || entry.name]));
    } catch {
      return new Map();
    }
  }

  // ───────────── Resolution ─────────────

  /** Resolves a project from the argument, NIMBUZ_PROJECT, the CLI's saved context, or the only one. */
  async project(input) {
    const query = input || this.options.project;
    const saved = this.profile.project;
    if (!query && saved?.id) return { id: saved.id, name: saved.name };
    if (query && isUuid(query)) {
      const found = (await this.listProjects().catch(() => [])).find((p) => p.id === query);
      return { id: query, name: found?.name ?? query };
    }
    const projects = await this.listProjects();
    if (query) {
      const project = matchByName(projects, query, { kind: "project", nameKeys: ["name", "projectName"] });
      return { id: project.id || project.projectId, name: project.name || project.projectName };
    }
    if (projects.length === 1) return { id: projects[0].id, name: projects[0].name };
    if (!projects.length) throw new ToolError("This Nimbuz account has no projects yet.");
    throw new ToolError("Several projects exist; say which one.", {
      hint: `Pass "project" (one of: ${projects.map((p) => p.name).join(", ")}), or set NIMBUZ_PROJECT.`
    });
  }

  /** Resolves an environment within a project. */
  async environment(project, input) {
    const query = input || this.options.environment;
    const saved = this.profile.environment;
    const savedProject = this.profile.project;
    if (!query && saved?.id && savedProject?.id === project.id) return { id: saved.id, name: saved.name };
    if (query && isEnvId(query)) {
      const found = (await this.listEnvironments(project.id).catch(() => [])).find((env) => env.id === query);
      return { id: query, name: found?.name ?? query };
    }
    const envs = await this.listEnvironments(project.id);
    if (query) {
      const env = matchByName(envs, query, { kind: "environment" });
      return { id: env.id, name: env.name, region: env.region };
    }
    if (envs.length === 1) return { id: envs[0].id, name: envs[0].name, region: envs[0].region };
    if (!envs.length) throw new ToolError(`Project "${project.name}" has no environments.`);
    throw new ToolError(`Project "${project.name}" has several environments; say which one.`, {
      hint: `Pass "environment" (one of: ${envs.map((e) => e.name).join(", ")}), or set NIMBUZ_ENV.`
    });
  }

  /** { project, environment, projectId, environmentId } */
  async scope({ project, environment } = {}) {
    const p = await this.project(project);
    const e = await this.environment(p, environment);
    return { project: p, environment: e, projectId: p.id, environmentId: e.id };
  }

  async app(scope, input) {
    const apps = await this.listApps(scope);
    if (isUuid(input) && !apps.some((app) => app.id === input)) return { id: input, name: input };
    return matchByName(apps, input, { kind: "app", idKeys: ["id", "deploymentId", "_id"] });
  }

  async tool(scope, input) {
    return matchByName(await this.listTools(scope), input, { kind: "tool" });
  }
}
