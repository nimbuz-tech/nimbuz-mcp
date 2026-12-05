import { z } from "zod";

import { appDetail, fetchDeployment, fetchReleases, slimApp, slimRelease, withLiveStatus } from "../core/workloads.js";
import { register as registerActions } from "./app-actions.js";
import { defineTool, scopeInfo, scopeShape } from "./define.js";

const appArg = z.string().describe("App (deployment) name or ID.");

export function register(server, options) {
  defineTool(server, options, {
    name: "list_apps",
    title: "List apps",
    description: "Lists the apps (deployments) in an environment with their live status, URL, instance type and source.",
    input: { ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const apps = await withLiveStatus(session, scope, [...(await session.listApps(scope))]);
      return { ...scopeInfo(scope), apps: apps.map(slimApp) };
    }
  });

  defineTool(server, options, {
    name: "get_app",
    title: "Get app",
    description:
      "Shows an app's full configuration: source (git URL and branch), build commands, instance type, replicas/autoscaling, port, health check, environment variables and the names of its secrets (secret values are masked).",
    input: { app: appArg, ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await session.app(scope, args.app);
      const app = await fetchDeployment(session, scope, ref.id || ref.deploymentId);
      await withLiveStatus(session, scope, [app]);
      return { ...scopeInfo(scope), app: appDetail(app) };
    }
  });

  defineTool(server, options, {
    name: "get_app_status",
    title: "App status",
    description:
      "Shows an app's live status (from the status engine — more accurate than the stored status), the reason when it is unhealthy, and its latest build/release. Use this to check whether a deploy finished or why an app is failing.",
    input: { app: appArg, ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await session.app(scope, args.app);
      const id = ref.id || ref.deploymentId;
      const [app, releases] = await Promise.all([fetchDeployment(session, scope, id), fetchReleases(session, id, { limit: 1 }).catch(() => ({ releases: [] }))]);
      await withLiveStatus(session, scope, [app]);
      const summary = slimApp(app);
      return {
        ...scopeInfo(scope),
        app: app?.name ?? ref.name,
        status: summary.status,
        storedStatus: app?.status,
        releaseStatus: app?.releaseStatus,
        statusReason: app?.statusReason,
        reasonCode: app?.reasonCode,
        url: summary.url,
        latestRelease: releases.releases[0] ? slimRelease(releases.releases[0]) : undefined,
        hint: /fail|error|crash/i.test(`${summary.status} ${app?.releaseStatus}`)
          ? `Check the logs with get_logs (app "${app?.name}"), and build logs with get_logs build=true.`
          : undefined
      };
    }
  });

  defineTool(server, options, {
    name: "list_releases",
    title: "List releases",
    description: "Lists an app's builds/releases, newest first: status, branch, commit, build job name and timestamps.",
    input: { app: appArg, ...scopeShape, limit: z.number().int().min(1).max(100).optional().describe("How many releases to return (default 10).") },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await session.app(scope, args.app);
      const { releases, total } = await fetchReleases(session, ref.id || ref.deploymentId, { limit: args.limit ?? 10 });
      return { ...scopeInfo(scope), app: ref.name, total, releases: releases.map(slimRelease) };
    }
  });

  defineTool(server, options, {
    name: "get_app_secrets",
    title: "Get app secrets",
    description: "Returns an app's secret environment variables in plain text. Only use when the user explicitly needs the values.",
    sensitive: true,
    input: { app: appArg, ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const ref = await session.app(scope, args.app);
      const app = await fetchDeployment(session, scope, ref.id || ref.deploymentId);
      return { ...scopeInfo(scope), app: app?.name, secrets: app?.secret ?? app?.secrets ?? {} };
    }
  });

  registerActions(server, options);
}
