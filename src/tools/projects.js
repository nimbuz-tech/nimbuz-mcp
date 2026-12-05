import { z } from "zod";

import { unwrap } from "../core/client.js";
import { ToolError } from "../core/errors.js";
import { RESOURCE_NAME_RE } from "../core/spec.js";
import { asArray, compact, pick } from "../core/util.js";
import { confirmShape, defineTool, requireConfirm, scopeInfo, scopeShape } from "./define.js";

const DEFAULT_REGION = "ap-south-1";
const nameArg = (what) => z.string().describe(`${what} name: 3-50 letters, digits or dashes.`);

function checkName(name, what) {
  if (!RESOURCE_NAME_RE.test(String(name))) throw new ToolError(`Invalid ${what} name "${name}".`, { hint: "Use 3-50 letters, digits or dashes." });
}

async function environmentRecord(session, id) {
  const raw = unwrap(await session.api.get("project/v1/environments", { query: { id } }));
  return Array.isArray(raw) ? raw[0] : raw;
}

const PROJECT_KEYS = ["id", "name", "description", "createdAt", "updatedAt"];
const ENV_KEYS = ["id", "name", "region", "status", "type", "createdAt"];
const LIMIT_KEYS = ["cpuMaxUserLimit", "cpuMaxPlatformLimit", "memoryMaxUserLimit", "memoryMaxPlatformLimit", "pvcStorageMaxUserLimit", "pvcStorageMaxPlatformLimit"];

/** Limits arrive as strings ("10"); return numbers where they parse. */
function numericLimits(env) {
  return Object.fromEntries(Object.entries(pick(env, LIMIT_KEYS)).map(([key, value]) => [key, Number.isFinite(Number(value)) ? Number(value) : value]));
}

/**
 * Quotas come as { allocatedLimits, usedResources } (current services),
 * { hard, used } (Kubernetes ResourceQuota), or { resource: value }.
 */
export function quotaRows(quotas) {
  if (!quotas || typeof quotas !== "object") return [];
  const hard = quotas.allocatedLimits ?? quotas.hard ?? quotas.status?.hard;
  const used = quotas.usedResources ?? quotas.used ?? quotas.status?.used;
  if (hard && typeof hard === "object") return Object.keys(hard).map((resource) => compact({ resource, used: used?.[resource], limit: hard[resource] }));
  return Object.entries(quotas).map(([resource, value]) =>
    compact({ resource, used: typeof value === "object" ? value.used ?? value.usage : undefined, limit: typeof value === "object" ? value.hard ?? value.limit : value })
  );
}

export function register(server, options) {
  defineTool(server, options, {
    name: "list_projects",
    title: "List projects",
    description: "Lists every Nimbuz project in the account. A project groups environments (production, staging, …), which hold apps and managed tools.",
    run: async (_args, session) => (await session.listProjects()).map((p) => pick(p, PROJECT_KEYS))
  });

  defineTool(server, options, {
    name: "get_project",
    title: "Get project",
    description: "Shows one project with its environments.",
    input: { project: scopeShape.project },
    run: async (args, session) => {
      const ref = await session.project(args.project);
      const [project, envs] = await Promise.all([
        session.api.get(`project/v1/projects/${ref.id}`).then(unwrap),
        session.listEnvironments(ref.id).catch(() => [])
      ]);
      return { ...pick(project ?? ref, [...PROJECT_KEYS, "gitProviders"]), environments: envs.map((e) => pick(e, ENV_KEYS)) };
    }
  });

  defineTool(server, options, {
    name: "list_environments",
    title: "List environments",
    description: "Lists the environments of a project (IDs look like env-xxxx).",
    input: { project: scopeShape.project },
    run: async (args, session) => {
      const project = await session.project(args.project);
      return { project: project.name, environments: (await session.listEnvironments(project.id)).map((e) => pick(e, ENV_KEYS)) };
    }
  });

  defineTool(server, options, {
    name: "get_environment",
    title: "Get environment",
    description: "Shows one environment with its CPU, memory and storage limits (user limit and platform maximum) and resource quotas.",
    input: { ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const env = await environmentRecord(session, scope.environmentId);
      return {
        project: scope.project.name,
        ...pick(env, ENV_KEYS),
        limits: numericLimits(env),
        quotas: quotaRows(env?.resourceQuotas)
      };
    }
  });

  defineTool(server, options, {
    name: "get_environment_usage",
    title: "Environment quota usage",
    description: "Shows how much of the environment's resource quota (CPU, memory, storage, workloads) is still available. Check this before creating or scaling apps.",
    input: { ...scopeShape, plan: z.string().optional().describe('Account plan name used to look up plan maximums (default "lite").') },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const plan = args.plan || "lite";
      const [usage, planLimits] = await Promise.all([
        session.api
          .get(`deployment/v1/environments/${scope.environmentId}/resource-quotas/usage`, { query: { plan } })
          .then(unwrap)
          .catch((error) => {
            if (error.status === 404) return null;
            throw error;
          }),
        session.api.get(`user/v1/plans/${plan}`).then(unwrap).catch(() => [])
      ]);
      if (usage === null) {
        // Older deployments lack the usage endpoint; the environment's quotas carry the same data.
        const raw = unwrap(await session.api.get("project/v1/environments", { query: { id: scope.environmentId } }));
        return { ...scopeInfo(scope), quotas: quotaRows((Array.isArray(raw) ? raw[0] : raw)?.resourceQuotas) };
      }
      const limits = Object.fromEntries(asArray(planLimits).map((row) => [row.resource_type, row]));
      return {
        ...scopeInfo(scope),
        quotas: asArray(usage).map((row) =>
          compact({ resource: row.resource_type, remaining: row.remaining, planMax: limits[row.resource_type]?.max_limit ?? limits[row.resource_type]?.default_limit, unit: limits[row.resource_type]?.unit })
        )
      };
    }
  });

  // ───────────── Changes ─────────────

  defineTool(server, options, {
    name: "create_project",
    title: "Create project",
    kind: "write",
    description: "Creates a project together with its first environment (default \"production\"). Check get_account_limits if the account may be at its project limit.",
    input: {
      name: nameArg("Project"),
      description: z.string().optional().describe("Short description shown in the portal."),
      environment: z.string().optional().describe('Name of the first environment (default "production").'),
      region: z.string().optional().describe(`Region (default ${DEFAULT_REGION}).`)
    },
    run: async (args, session) => {
      checkName(args.name, "project");
      const envName = args.environment || "production";
      checkName(envName, "environment");
      const project = unwrap(
        await session.api.post("project/v1/projects", { name: args.name, description: args.description ?? "", envName, region: args.region || session.profile.region || DEFAULT_REGION })
      );
      return compact({ created: true, ...pick(project, PROJECT_KEYS), environment: project?.environment ? pick(project.environment, ENV_KEYS) : undefined });
    }
  });

  defineTool(server, options, {
    name: "update_project",
    title: "Update project",
    kind: "write",
    idempotent: true,
    description: "Renames a project or changes its description.",
    input: { project: scopeShape.project, name: z.string().optional().describe("New name."), description: z.string().optional().describe("New description.") },
    run: async (args, session) => {
      if (args.name === undefined && args.description === undefined) throw new ToolError("Nothing to update.", { hint: "Pass name and/or description." });
      const ref = await session.project(args.project);
      const current = unwrap(await session.api.get(`project/v1/projects/${ref.id}`));
      const body = { name: args.name ?? current?.name ?? ref.name, description: args.description ?? current?.description ?? "" };
      checkName(body.name, "project");
      const updated = unwrap(await session.api.patch(`project/v1/projects/${ref.id}`, body));
      return { updated: true, id: ref.id, ...pick(updated && typeof updated === "object" ? updated : body, ["name", "description"]) };
    }
  });

  defineTool(server, options, {
    name: "delete_project",
    title: "Delete project",
    kind: "destructive",
    description: "Permanently deletes a project. Its environments must be deleted first. Ask the user before calling.",
    input: { project: z.string().describe("Project name or ID."), ...confirmShape("project") },
    run: async (args, session) => {
      const ref = await session.project(args.project);
      requireConfirm(args, ref.name, "project");
      await session.api.delete(`project/v1/projects/${ref.id}`);
      return { deleted: ref.name, id: ref.id };
    }
  });

  defineTool(server, options, {
    name: "create_environment",
    title: "Create environment",
    kind: "write",
    description: "Adds an environment (e.g. staging) to a project.",
    input: { project: scopeShape.project, name: nameArg("Environment"), region: z.string().optional().describe(`Region (default ${DEFAULT_REGION}).`) },
    run: async (args, session) => {
      checkName(args.name, "environment");
      const project = await session.project(args.project);
      if ((await session.listEnvironments(project.id)).some((env) => env.name === args.name)) {
        throw new ToolError(`Project "${project.name}" already has an environment "${args.name}".`);
      }
      const env = unwrap(await session.api.post("project/v1/environments", { projectId: project.id, name: args.name, region: args.region || session.profile.region || DEFAULT_REGION }));
      return { created: true, project: project.name, ...pick(env ?? { name: args.name }, ENV_KEYS) };
    }
  });

  defineTool(server, options, {
    name: "update_environment",
    title: "Update environment",
    kind: "write",
    idempotent: true,
    description:
      "Renames an environment or changes its user limits for total CPU (cores), memory (GiB) and storage (GiB). Limits cannot exceed the platform maximum shown by get_environment.",
    input: {
      ...scopeShape,
      name: z.string().optional().describe("New name."),
      cpu: z.number().positive().optional().describe("CPU limit in cores."),
      memory: z.number().positive().optional().describe("Memory limit in GiB."),
      storage: z.number().positive().optional().describe("Persistent storage limit in GiB.")
    },
    run: async (args, session) => {
      if ([args.name, args.cpu, args.memory, args.storage].every((v) => v === undefined)) throw new ToolError("Nothing to update.", { hint: "Pass name, cpu, memory or storage." });
      const scope = await session.scope(args);
      const current = await environmentRecord(session, scope.environmentId);
      const limit = (user, platform) => Number(current?.[user] ?? current?.[platform]);
      // The API replaces the whole record: send every field.
      const body = {
        id: scope.environmentId,
        projectId: scope.projectId,
        name: args.name ?? current?.name ?? scope.environment.name,
        cpuMaxUserLimit: args.cpu ?? limit("cpuMaxUserLimit", "cpuMaxPlatformLimit"),
        memoryMaxUserLimit: args.memory ?? limit("memoryMaxUserLimit", "memoryMaxPlatformLimit"),
        pvcStorageMaxUserLimit: args.storage ?? limit("pvcStorageMaxUserLimit", "pvcStorageMaxPlatformLimit")
      };
      checkName(body.name, "environment");
      for (const [key, platformKey] of [["cpuMaxUserLimit", "cpuMaxPlatformLimit"], ["memoryMaxUserLimit", "memoryMaxPlatformLimit"], ["pvcStorageMaxUserLimit", "pvcStorageMaxPlatformLimit"]]) {
        const max = Number(current?.[platformKey]);
        if (Number.isFinite(max) && body[key] > max) throw new ToolError(`${key} ${body[key]} is above the platform maximum ${max}.`);
      }
      await session.api.put("project/v1/environments", body);
      return { updated: true, project: scope.project.name, ...pick(body, ["id", "name", "cpuMaxUserLimit", "memoryMaxUserLimit", "pvcStorageMaxUserLimit"]) };
    }
  });

  defineTool(server, options, {
    name: "delete_environment",
    title: "Delete environment",
    kind: "destructive",
    description: "Permanently deletes an environment. Its apps and tools must be deleted first. Ask the user before calling.",
    input: { project: scopeShape.project, environment: z.string().describe("Environment name or ID."), ...confirmShape("environment") },
    run: async (args, session) => {
      const project = await session.project(args.project);
      const env = await session.environment(project, args.environment);
      requireConfirm(args, env.name, "environment");
      await session.api.delete("project/v1/environments", { query: { id: env.id, projectId: project.id } });
      return { deleted: env.name, id: env.id, project: project.name };
    }
  });
}
