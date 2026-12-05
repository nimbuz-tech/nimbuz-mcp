import { z } from "zod";

import { unwrap } from "../core/client.js";
import { matchByName } from "../core/session.js";
import { ToolError } from "../core/errors.js";
import { APP_NAME_RE, sourceCodeBody } from "../core/spec.js";
import { asArray, compact, newestFirst, parseTime, pick } from "../core/util.js";
import { confirmShape, defineTool, requireConfirm, scopeInfo, scopeShape } from "./define.js";

const cronArg = z.string().describe("Cron job name or ID.");
const vars = z.record(z.string(), z.string());

async function listCronjobs(session, scope) {
  return session.memo(`cron:${scope.environmentId}`, async () =>
    asArray(unwrap(await session.api.get("deployment/v1/cronjobs/list", { query: { projectId: scope.projectId, environmentId: scope.environmentId } })), "cronjobs")
  );
}

export function register(server, options) {
  defineTool(server, options, {
    name: "list_cronjobs",
    title: "List cron jobs",
    description: "Lists the scheduled (cron) jobs in an environment with schedule, status and last release status.",
    input: { ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const jobs = await listCronjobs(session, scope);
      return {
        ...scopeInfo(scope),
        cronjobs: jobs.map((j) => compact({ ...pick(j, ["id", "name", "schedule", "status", "releaseStatus", "updatedAt"]), source: j.sourceCode?.gitUrl, instanceType: j.application?.instanceType }))
      };
    }
  });

  defineTool(server, options, {
    name: "list_cron_executions",
    title: "Cron job runs",
    description: "Lists recent runs of one cron job (or of every cron job in the environment), newest first, with status and duration. Get a run's logs with get_logs using its jobName.",
    input: {
      cronjob: z.string().optional().describe("Cron job name or ID (default: all cron jobs)."),
      ...scopeShape,
      status: z.enum(["running", "success", "failed", "unknown"]).optional().describe("Only executions with this status."),
      since: z.string().optional().describe('Only runs after this time, e.g. "24h" or an ISO date.'),
      limit: z.number().int().min(1).max(200).optional().describe("Default 20.")
    },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const all = await listCronjobs(session, scope);
      const jobs = args.cronjob ? [matchByName(all, args.cronjob, { kind: "cron job" })] : all;
      const limit = args.limit ?? 20;
      const query = { projectId: scope.projectId, environmentId: scope.environmentId, page: 1, limit, status: args.status?.toUpperCase(), from: parseTime(args.since, "since")?.toISOString() };
      const results = await Promise.all(jobs.map((job) => session.api.get("deployment/v1/cronjobs/executions", { query: { ...query, cronjobId: job.id } }).then(unwrap)));
      const runs = newestFirst(results.flatMap((r) => asArray(r, "records", "executions")), "startedAt").slice(0, limit);
      return {
        ...scopeInfo(scope),
        runs: runs.map((r) => compact({ ...pick(r, ["cronjobName", "jobName", "status", "startedAt", "finishedAt"]), durationSeconds: r.durationSeconds !== undefined ? Math.round(r.durationSeconds) : undefined }))
      };
    }
  });

  // ───────────── Changes ─────────────

  defineTool(server, options, {
    name: "create_cronjob",
    title: "Create cron job",
    kind: "write",
    description: "Creates a scheduled job that builds a container from Git (or a local archive) and runs it on a cron schedule (UTC).",
    input: {
      name: z.string().describe("Job name: 3-40 lowercase letters, digits or dashes."),
      schedule: z.string().describe('Cron expression, e.g. "0 */6 * * *" (every 6 hours, UTC).'),
      repo: z.string().optional().describe("Git repository URL or owner/repo."),
      branch: z.string().optional().describe("Git branch (default main)."),
      archive: z.string().optional().describe("Instead of Git: absolute path to a local .zip/.tar."),
      dir: z.string().optional().describe("Sub-folder of the repository to build."),
      dockerfile: z.string().optional().describe("Dockerfile name (default: auto-detect / buildpacks)."),
      instance: z.string().optional().describe("Instance type (default small.m)."),
      env: vars.optional().describe("Environment variables KEY → value."),
      secrets: vars.optional().describe("Secret variables KEY → value (masked in all output)."),
      paused: z.boolean().optional().describe("Create it disabled."),
      ...scopeShape
    },
    run: async (args, session) => {
      if (!APP_NAME_RE.test(args.name)) throw new ToolError(`Invalid cron job name "${args.name}".`, { hint: "Use 3-40 lowercase letters, digits or dashes." });
      if (String(args.schedule).trim().split(/\s+/).length !== 5) throw new ToolError(`"${args.schedule}" is not a 5-field cron expression.`);
      const scope = await session.scope(args);
      const sourceCode = await sourceCodeBody(session, scope, args);
      if (!sourceCode) throw new ToolError("No source given.", { hint: 'Pass "repo" or "archive".' });
      delete sourceCode.vcsAutoDeploy;
      const body = {
        name: args.name,
        schedule: args.schedule.trim(),
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        sourceCode,
        application: { replicas: "1", instanceType: args.instance || "small.m" },
        config: { name: "", path: "", data: "" },
        environment: args.env ?? {},
        secret: args.secrets ?? {}
      };
      if (args.paused) body.action = "pause";
      const data = unwrap(await session.api.post("deployment/v1/cronjobs", body));
      return compact({ ...scopeInfo(scope), created: args.name, id: data?.id, schedule: body.schedule, paused: args.paused || undefined });
    }
  });

  defineTool(server, options, {
    name: "control_cronjob",
    title: "Enable or disable cron job",
    kind: "write",
    idempotent: true,
    description: "Enables (start) or disables (stop) a cron job's schedule.",
    input: { cronjob: cronArg, action: z.enum(["start", "stop"]).describe("start enables the schedule, stop disables it."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const job = matchByName(await listCronjobs(session, scope), args.cronjob, { kind: "cron job" });
      await session.api.put("deployment/v1/cronjobs/action", { projectId: scope.projectId, environmentId: scope.environmentId, cronjobId: job.id, action: args.action });
      return { ...scopeInfo(scope), cronjob: job.name, enabled: args.action === "start" };
    }
  });

  defineTool(server, options, {
    name: "delete_cronjob",
    title: "Delete cron job",
    kind: "destructive",
    description: "Permanently deletes a cron job and its run history. Ask the user before calling.",
    input: { cronjob: cronArg, ...confirmShape("cron job"), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const job = matchByName(await listCronjobs(session, scope), args.cronjob, { kind: "cron job" });
      requireConfirm(args, job.name, "cron job");
      await session.api.delete("deployment/v1/cronjobs", { body: { projectId: scope.projectId, environmentId: scope.environmentId, cronjobId: job.id } });
      return { ...scopeInfo(scope), deleted: job.name };
    }
  });
}
