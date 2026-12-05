// AI model endpoints (LLM gateway).
import { z } from "zod";

import { unwrap } from "../core/client.js";
import { matchByName } from "../core/session.js";
import { ToolError } from "../core/errors.js";
import { asArray, compact, parseTime } from "../core/util.js";
import { confirmShape, defineTool, requireConfirm, scopeShape } from "./define.js";

const endpointArg = z.string().describe("AI endpoint name or ID.");

/** OpenAI-compatible base URL for AI endpoint keys (same rule as the CLI). */
function inferenceBase(session) {
  return session.apiUrl.includes(".dev.") ? "https://ai.dev.nimbuz.tech" : "https://ai.nimbuz.tech";
}

/** Key material: the full key only when secrets are enabled, otherwise its prefix and a note. */
function keyResult(session, options, data) {
  const key = data?.apiKey;
  if (!key) return {};
  if (options.allowSecrets) return { apiKey: key, baseUrl: inferenceBase(session), note: "Shown only once: store it now." };
  return {
    keyPrefix: `${String(key).slice(0, 8)}…`,
    baseUrl: inferenceBase(session),
    note: "The new key is not shown because this MCP server runs with secrets disabled. Get a key with rotate_ai_key (needs NIMBUZ_MCP_ALLOW_SECRETS=true) or in the Nimbuz portal."
  };
}

function normalizeModels(raw) {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const nested = value.models ?? value.items;
    if (Array.isArray(nested)) return nested;
    return Object.entries(value).flatMap(([provider, models]) =>
      Array.isArray(models) ? models.map((model) => ({ provider, ...(typeof model === "object" ? model : { id: model, name: model }) })) : []
    );
  }
  return [];
}

async function endpoints(session) {
  return session.memo("llms", async () => asArray(unwrap(await session.api.get("llmgateway/v1/llms")), "llms"));
}

function slimEndpoint(r) {
  return compact({
    id: r.id,
    name: r.name,
    model: r.nimbuzModelId || r.model,
    status: r.status,
    environmentId: r.envId,
    keyPrefix: r.activeKeyPrefix || r.keyPrefix,
    rateLimitPerMinute: r.currentRateLimitPerMinute,
    requests7d: r.requests_7d ?? r.requests7d ?? r.usage?.requests,
    tokens7d: r.totalTokens_7d ?? r.tokens7d,
    createdAt: r.createdAt
  });
}

export function register(server, options) {
  defineTool(server, options, {
    name: "list_ai_models",
    title: "List AI models",
    description: "Lists the AI models available through Nimbuz AI endpoints, with vendor, context size and price per million input/output tokens.",
    run: async (_args, session) =>
      normalizeModels(unwrap(await session.api.get("llmgateway/v1/models"))).map((m) =>
        compact({
          id: m.nimbuzModelId || m.id,
          name: m.name,
          vendor: m.parent || m.provider,
          context: m.price?.context || m.contextLength || m.contextWindow,
          inputPerMillion: m.price?.input ?? m.inputPricePerMillion ?? m.pricing?.input,
          outputPerMillion: m.price?.output ?? m.outputPricePerMillion ?? m.pricing?.output,
          status: m.status
        })
      )
  });

  defineTool(server, options, {
    name: "list_ai_endpoints",
    title: "List AI endpoints",
    description: "Lists the account's AI endpoints (an endpoint = a model + an API key + rate limit) with 7-day usage. API keys are never shown, only their prefix.",
    input: { ...scopeShape },
    run: async (args, session) => {
      let rows = await endpoints(session);
      if (args.project || args.environment) {
        const scope = await session.scope(args);
        rows = rows.filter((row) => !row.envId || row.envId === scope.environmentId);
      }
      return rows.map(slimEndpoint);
    }
  });

  defineTool(server, options, {
    name: "get_ai_usage",
    title: "AI endpoint usage",
    description: "Requests, tokens, errors and cost of an AI endpoint over a time window, plus recent requests.",
    input: {
      endpoint: z.string().describe("AI endpoint name or ID."),
      since: z.string().optional().describe('Window, e.g. "24h", "7d" (default 7d).'),
      limit: z.number().int().min(1).max(200).optional().describe("Recent requests to include (default 20).")
    },
    run: async (args, session) => {
      const llm = matchByName(await endpoints(session), args.endpoint, { kind: "AI endpoint" });
      const since = args.since || "7d";
      const data = unwrap(
        await session.api.get(`llmgateway/v1/llms/${llm.id}/usage`, { query: { from: parseTime(since, "since").toISOString(), to: new Date().toISOString(), limit: args.limit ?? 20 } })
      );
      return { endpoint: llm.name, window: `last ${since}`, summary: data?.summary ?? data, recent: asArray(data?.events).slice(0, args.limit ?? 20) };
    }
  });

  // ───────────── Changes ─────────────

  defineTool(server, options, {
    name: "create_ai_endpoint",
    title: "Create AI endpoint",
    kind: "write",
    description: "Creates an AI endpoint for a model (see list_ai_models) in an environment: an OpenAI-compatible URL with its own API key and rate limit.",
    input: { name: z.string().describe("Endpoint name."), model: z.string().describe("Model ID from list_ai_models."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const data = unwrap(await session.api.post("llmgateway/v1/llms", { projectId: scope.projectId, envId: scope.environmentId, name: args.name, nimbuzModelId: args.model }));
      return compact({ created: true, endpoint: args.name, id: data?.id ?? data?.llm?.id, model: args.model, environment: scope.environment.name, ...keyResult(session, options, data) });
    }
  });

  defineTool(server, options, {
    name: "rotate_ai_key",
    title: "Rotate AI endpoint key",
    kind: "write",
    sensitive: true,
    description: "Issues a new API key for an AI endpoint and returns it. The old key stops working immediately. Ask the user before calling.",
    input: { endpoint: endpointArg },
    run: async (args, session) => {
      const llm = matchByName(await endpoints(session), args.endpoint, { kind: "AI endpoint" });
      const data = unwrap(await session.api.post(`llmgateway/v1/llms/${llm.id}/rotate-key`, {}));
      return { endpoint: llm.name, ...keyResult(session, options, data) };
    }
  });

  defineTool(server, options, {
    name: "set_ai_rate_limit",
    title: "Set AI rate limit",
    kind: "write",
    idempotent: true,
    description: "Sets the requests-per-minute limit of an AI endpoint's active key.",
    input: { endpoint: endpointArg, requestsPerMinute: z.number().int().min(1).describe("Maximum requests per minute for the key."), keyId: z.string().optional().describe("Key ID (default: the active key).") },
    run: async (args, session) => {
      const llm = matchByName(await endpoints(session), args.endpoint, { kind: "AI endpoint" });
      const keys = asArray(llm.keys);
      const keyId = args.keyId || llm.activeKeyId || (keys.find((k) => String(k.status ?? "active").toLowerCase() === "active") ?? keys[0])?.id;
      if (!keyId) throw new ToolError(`${llm.name} has no API key to limit.`);
      await session.api.put(`llmgateway/v1/llms/${llm.id}/keys/${keyId}/rate-limit`, { rateLimitPerMinute: args.requestsPerMinute });
      return { endpoint: llm.name, keyId, rateLimitPerMinute: args.requestsPerMinute };
    }
  });

  defineTool(server, options, {
    name: "revoke_ai_endpoint",
    title: "Revoke AI endpoint",
    kind: "destructive",
    description: "Permanently revokes an AI endpoint: its API keys stop working. Ask the user before calling.",
    input: { endpoint: endpointArg, ...confirmShape("AI endpoint") },
    run: async (args, session) => {
      const llm = matchByName(await endpoints(session), args.endpoint, { kind: "AI endpoint" });
      requireConfirm(args, llm.name, "AI endpoint");
      await session.api.post(`llmgateway/v1/llms/${llm.id}/revoke`, {});
      return { revoked: llm.name, id: llm.id };
    }
  });
}
