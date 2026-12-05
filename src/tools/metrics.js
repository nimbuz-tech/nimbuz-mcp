import { z } from "zod";

import { unwrap } from "../core/client.js";
import { summarizeMetric } from "../core/format.js";
import { parseDuration } from "../core/util.js";
import { defineTool, scopeInfo, scopeShape } from "./define.js";

const TYPES = ["cpu", "memory", "ephemeral"];

const windowShape = {
  since: z.string().optional().describe('Time window ending now, e.g. "15m", "1h", "6h", "7d" (default 1h).'),
  step: z.number().int().min(15).optional().describe("Resolution in seconds (min 15). Usually omit.")
};

function timeWindow(args) {
  const since = args.since || "1h";
  const to = new Date();
  const from = new Date(to.getTime() - parseDuration(since, "since"));
  const step = args.step ?? Math.max(15, Math.round((to - from) / 1000 / 120));
  return { since, query: { from: from.toISOString(), to: to.toISOString(), step } };
}

async function workloadMetrics(session, args, kind) {
  const scope = await session.scope(args);
  const ref = kind === "app" ? await session.app(scope, args.name) : await session.tool(scope, args.name);
  const selector = kind === "app" ? { deploymentId: ref.id || ref.deploymentId } : { toolId: ref.id };
  const types = args.type ? [args.type] : TYPES;
  const window = timeWindow(args);
  const results = await Promise.all(
    types.map((resourceType) =>
      session.api
        .get("metrics/v1/resources", { query: { namespace: scope.environmentId, resourceType, ...selector, ...window.query } })
        .then((body) => summarizeMetric(resourceType, unwrap(body)))
        .catch((error) => ({ type: resourceType, error: error.message }))
    )
  );
  return { ...scopeInfo(scope), [kind]: ref.name, window: `last ${window.since}`, metrics: results };
}

function multiSummary(data) {
  return ["cpu", "memory", "disk"].filter((type) => data?.[type]).map((type) => summarizeMetric(type, data[type]));
}

export function register(server, options) {
  const typeArg = z.enum(TYPES).optional().describe("Only this resource type (default: all).");

  defineTool(server, options, {
    name: "get_app_metrics",
    title: "App metrics",
    description: "CPU, memory and ephemeral-storage usage of an app over a time window, summarised (current/avg/min/max vs request and limit, % of limit).",
    input: { name: z.string().describe("App name or ID."), ...scopeShape, type: typeArg, ...windowShape },
    run: (args, session) => workloadMetrics(session, args, "app")
  });

  defineTool(server, options, {
    name: "get_tool_metrics",
    title: "Tool metrics",
    description: "CPU, memory and ephemeral-storage usage of an installed managed tool over a time window, summarised.",
    input: { name: z.string().describe("Installed tool name or ID."), ...scopeShape, type: typeArg, ...windowShape },
    run: (args, session) => workloadMetrics(session, args, "tool")
  });

  defineTool(server, options, {
    name: "get_environment_metrics",
    title: "Environment metrics",
    description: "Total CPU, memory and storage usage of a whole environment over a time window, summarised.",
    input: { ...scopeShape, ...windowShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const window = timeWindow(args);
      const data = unwrap(await session.api.get("metrics/v1/namespace", { query: { namespace: scope.environmentId, ...window.query } }));
      return { ...scopeInfo(scope), window: `last ${window.since}`, metrics: multiSummary(data) };
    }
  });

  defineTool(server, options, {
    name: "get_container_metrics",
    title: "Container metrics",
    description: "CPU, memory and storage usage of a single pod container over a time window, summarised.",
    input: { pod: z.string().describe("Pod name."), container: z.string().describe("Container name."), ...scopeShape, ...windowShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const window = timeWindow(args);
      const data = unwrap(
        await session.api.get("metrics/v1/container", { query: { namespace: scope.environmentId, pod: args.pod, container: args.container, ...window.query } })
      );
      return { ...scopeInfo(scope), pod: args.pod, container: args.container, window: `last ${window.since}`, metrics: multiSummary(data) };
    }
  });
}
