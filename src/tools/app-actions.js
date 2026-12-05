// Mutating app (deployment) tools. Registered by apps.js.
import { z } from "zod";

import { unwrap } from "../core/client.js";
import { ToolError } from "../core/errors.js";
import { APP_NAME_RE, createAppBody, currentSecrets, hasChanges, knownSource, mergeVars, parseGitUrl, updateAppBody } from "../core/spec.js";
import { fetchDeployment, fetchReleases, slimApp, waitForDeployment } from "../core/workloads.js";
import { compact } from "../core/util.js";
import { confirmShape, defineTool, progressReporter, requireConfirm, scopeInfo, scopeShape, waitShape } from "./define.js";

const appArg = z.string().describe("App (deployment) name or ID.");
const vars = z.record(z.string(), z.string());

const sourceShape = {
  repo: z.string().optional().describe("Git repository: https URL (GitHub, GitLab, Bitbucket) or owner/repo for GitHub. The account must have the Git provider connected in the portal for private repos."),
  branch: z.string().optional().describe("Git branch (default main)."),
  archive: z.string().optional().describe("Instead of Git: absolute path to a local .zip/.tar of the source on the machine running this MCP server."),
  dir: z.string().optional().describe("Sub-folder of the repository to build."),
  dockerfile: z.string().optional().describe("Dockerfile name (default: auto-detect / buildpacks)."),
  autoDeploy: z.boolean().optional().describe("Redeploy automatically on every push (Git only).")
};

const settingsShape = {
  instance: z.string().optional().describe("Instance type, e.g. nano.m, small.m, medium.m (see get_pricing_catalog)."),
  replicas: z.number().int().min(1).max(20).optional().describe("Fixed number of replicas (ignored when autoscale is on)."),
  autoscale: z
    .union([z.object({ min: z.number().int().min(1), max: z.number().int().min(1) }), z.literal(false)])
    .optional()
    .describe("Autoscaling bounds {min, max}, or false to turn autoscaling off."),
  port: z.number().int().min(1).max(65535).optional().describe("Container port the app listens on."),
  healthPath: z.string().optional().describe("HTTP health-check path, e.g. /health."),
  installCommand: z.string().optional().describe("Command that installs dependencies, e.g. npm ci (default: auto-detect)."),
  buildCommand: z.string().optional().describe("Command that builds the app, e.g. npm run build (default: auto-detect)."),
  startCommand: z.string().optional().describe("Command that starts the app, e.g. node server.js (default: auto-detect)."),
  storage: z.string().optional().describe("Persistent volume size, e.g. 1Gi.")
};

/** Reports the rollout: waits when asked, never fails on a slow build. */
async function rollout(session, scope, id, name, args, extra, target = "running") {
  const base = { ...scopeInfo(scope), app: name, id };
  if (!args.waitSeconds || !id) {
    return { ...base, status: "in progress", next: `Check progress with get_app_status (app "${name}"); build output with get_logs build=true.` };
  }
  const result = await waitForDeployment(session, scope, id, { timeoutMs: args.waitSeconds * 1000, target, onProgress: progressReporter(extra), signal: extra?.signal });
  const app = slimApp(result.app ?? {});
  if (result.failed) return { ...base, status: result.status, failed: true, reason: result.reason, url: app.url, next: `Diagnose with get_logs build=true and get_logs for "${name}".` };
  if (!result.done) return { ...base, status: result.status, finished: false, reason: result.reason, next: "Still rolling out. Check again with get_app_status." };
  return { ...base, status: result.status, finished: true, url: app.url };
}

async function appRef(session, scope, input) {
  const ref = await session.app(scope, input);
  return { id: ref.id || ref.deploymentId, name: ref.name ?? input };
}

export function register(server, options) {
  defineTool(server, options, {
    name: "create_app",
    title: "Create app",
    kind: "write",
    description:
      "Creates an app (deployment) from a Git repository or a local archive and starts its first build. Defaults: instance small.m, 1 replica, port 80. Check get_environment_usage first if the environment may be near its quota.",
    input: {
      name: z.string().describe("App name: 3-40 lowercase letters, digits or dashes. Becomes part of the public URL."),
      ...sourceShape,
      ...settingsShape,
      env: vars.optional().describe("Environment variables KEY → value."),
      secrets: vars.optional().describe("Secret variables KEY → value (stored encrypted, never shown back)."),
      ...waitShape,
      ...scopeShape
    },
    run: async (args, session, extra) => {
      if (!APP_NAME_RE.test(args.name)) throw new ToolError(`Invalid app name "${args.name}".`, { hint: "Use 3-40 lowercase letters, digits or dashes." });
      const scope = await session.scope(args);
      const existing = (await session.listApps(scope)).find((app) => app.name === args.name);
      if (existing) throw new ToolError(`An app named "${args.name}" already exists in ${scope.environment.name}.`, { hint: "Use update_app or redeploy_app, or pick another name." });
      const body = await createAppBody(session, scope, args);
      const created = unwrap(await session.api.post("deployment/v1/deployments", body));
      let id = created?.id || created?.deploymentId;
      if (!id) {
        session.cache.delete(`apps:${scope.environmentId}`);
        id = (await session.listApps(scope).catch(() => [])).find((app) => app.name === args.name)?.id;
      }
      return { created: true, ...(await rollout(session, scope, id, args.name, args, extra)) };
    }
  });

  defineTool(server, options, {
    name: "update_app",
    title: "Update app",
    kind: "write",
    idempotent: true,
    description:
      "Changes an app's settings (source, branch, instance type, replicas/autoscaling, port, health check, build commands, storage). Only the given settings change. Changing the source or build settings triggers a rebuild. For variables and secrets use set_app_variables.",
    input: { app: appArg, ...sourceShape, ...settingsShape, ...waitShape, ...scopeShape },
    run: async (args, session, extra) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      const current = await fetchDeployment(session, scope, ref.id);
      const body = await updateAppBody(session, scope, args, current);
      if (!hasChanges(body)) throw new ToolError("Nothing to update.", { hint: "Pass at least one setting, e.g. instance or replicas." });
      await session.api.put(`deployment/v1/deployments/${ref.id}`, body);
      return { updated: Object.keys(body).filter((key) => !["projectId", "environmentId"].includes(key)), ...(await rollout(session, scope, ref.id, current?.name ?? ref.name, args, extra)) };
    }
  });

  defineTool(server, options, {
    name: "redeploy_app",
    title: "Redeploy app",
    kind: "write",
    description: "Starts a new build and rollout of an app from its current source (the latest commit of its branch), optionally switching branch first.",
    input: { app: appArg, branch: z.string().optional().describe("Switch to this Git branch."), ...waitShape, ...scopeShape },
    run: async (args, session, extra) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      const current = await fetchDeployment(session, scope, ref.id);
      if (!current?.sourceCode) throw new ToolError("This app has no source configuration to redeploy.");
      const next = { ...current.sourceCode };
      if (args.branch) {
        if (next.type !== "vcs") throw new ToolError('"branch" only applies to apps built from Git.');
        next.gitUrl = `${parseGitUrl(next.gitUrl).repo} -b ${args.branch}`;
      }
      await session.api.put(`deployment/v1/deployments/${ref.id}`, { projectId: scope.projectId, environmentId: scope.environmentId, sourceCode: knownSource({ sourceCode: next }) });
      return { redeployed: true, branch: args.branch, ...(await rollout(session, scope, ref.id, current.name ?? ref.name, args, extra)) };
    }
  });

  defineTool(server, options, {
    name: "set_app_variables",
    title: "Set app variables and secrets",
    kind: "write",
    idempotent: true,
    description:
      "Adds, changes or removes an app's environment variables and secrets. Existing keys that are not mentioned stay as they are. The app restarts to pick up the change. Secret values are never returned.",
    input: {
      app: appArg,
      env: vars.optional().describe("Variables to add or change, KEY → value."),
      secrets: vars.optional().describe("Secrets to add or change, KEY → value."),
      unset: z.array(z.string()).optional().describe("Keys to remove (from variables and secrets)."),
      ...waitShape,
      ...scopeShape
    },
    run: async (args, session, extra) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      const current = await fetchDeployment(session, scope, ref.id);
      const unset = args.unset ?? [];
      const body = { projectId: scope.projectId, environmentId: scope.environmentId };
      const currentEnv = current?.environment ?? {};
      const currentSecret = currentSecrets(current);
      if (args.env || unset.some((key) => key in currentEnv)) body.environment = mergeVars(currentEnv, { set: args.env, unset });
      if (args.secrets || unset.some((key) => key in currentSecret)) body.secret = mergeVars(currentSecret, { set: args.secrets, unset });
      if (!hasChanges(body)) {
        throw new ToolError("Nothing to change.", { hint: unset.length ? `None of ${unset.join(", ")} is set on ${current?.name ?? ref.name}.` : "Pass env, secrets or unset." });
      }
      await session.api.put(`deployment/v1/deployments/${ref.id}`, body);
      return compact({
        changedVariables: Object.keys(args.env ?? {}),
        changedSecrets: Object.keys(args.secrets ?? {}),
        removed: unset.filter((key) => key in currentEnv || key in currentSecret),
        notSet: unset.filter((key) => !(key in currentEnv) && !(key in currentSecret)),
        ...(await rollout(session, scope, ref.id, current?.name ?? ref.name, args, extra))
      });
    }
  });

  defineTool(server, options, {
    name: "control_app",
    title: "Start, stop or restart app",
    kind: "write",
    idempotent: true,
    description: "Stops (scales to zero, keeps configuration; stopped apps are not billed for compute), starts again, or restarts an app.",
    input: { app: appArg, action: z.enum(["start", "stop", "restart"]).describe("start resumes a stopped app, stop scales it to zero replicas, restart restarts its instances."), ...waitShape, ...scopeShape },
    run: async (args, session, extra) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      const action = { start: "resume", stop: "pause", restart: "restart" }[args.action];
      await session.api.put(`deployment/v1/deployments/${ref.id}`, { action, projectId: scope.projectId, environmentId: scope.environmentId });
      return { action: args.action, ...(await rollout(session, scope, ref.id, ref.name, args, extra, args.action === "stop" ? "stopped" : "running")) };
    }
  });

  defineTool(server, options, {
    name: "cancel_build",
    title: "Cancel build",
    kind: "write",
    description: "Cancels an app's running build (the latest release unless releaseId is given).",
    input: { app: appArg, releaseId: z.string().optional().describe("Release ID from list_releases."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      const releaseId = args.releaseId || (await fetchReleases(session, ref.id, { limit: 1 })).releases[0]?.id;
      if (!releaseId) throw new ToolError(`No release of ${ref.name} to cancel.`);
      await session.api.put(`deployment/v1/deployments/cancelBuildJob/${ref.id}`, { releaseId });
      return { ...scopeInfo(scope), app: ref.name, cancelledRelease: releaseId };
    }
  });

  defineTool(server, options, {
    name: "delete_app",
    title: "Delete app",
    kind: "destructive",
    description: "Permanently deletes an app with its releases, volumes and domains. Ask the user before calling.",
    input: { app: appArg, ...confirmShape("app"), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await appRef(session, scope, args.app);
      requireConfirm(args, ref.name, "app");
      await session.api.delete("deployment/v1/deployments", { query: { deploymentId: ref.id, projectId: scope.projectId, environmentId: scope.environmentId } });
      return { ...scopeInfo(scope), deleted: ref.name, id: ref.id };
    }
  });
}
