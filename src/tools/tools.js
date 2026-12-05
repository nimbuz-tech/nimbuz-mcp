// Managed tools (PostgreSQL, MongoDB, n8n, …) from the Nimbuz catalog.
import { z } from "zod";

import { unwrap } from "../core/client.js";
import { NotFoundError, ToolError } from "../core/errors.js";
import { redact } from "../core/redact.js";
import { compact, pick } from "../core/util.js";
import { flatToolValues, slimTool, withLiveStatus } from "../core/workloads.js";
import { confirmShape, defineTool, requireConfirm, scopeInfo, scopeShape } from "./define.js";

const toolArg = z.string().describe("Installed tool name (e.g. orders-db) or ID.");

/** First sentence of a markdown description, for compact lists. */
export function shortDescription(text, max = 160) {
  const plain = String(text ?? "")
    .replace(/\\n|\n/g, " ")
    .replace(/#+\s*|\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .replace(/^\s*\S+\s+About\s+/i, "")
    .trim();
  const sentence = plain.match(/^.*?[.!?](\s|$)/)?.[0]?.trim() ?? plain;
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

async function findCatalogEntry(session, query) {
  const entries = await session.listCatalog();
  const lower = String(query).toLowerCase();
  const entry =
    entries.find((e) => String(e.id) === query) ||
    entries.find((e) => String(e.chart).toLowerCase() === lower) ||
    entries.find((e) => String(e.name).toLowerCase() === lower) ||
    entries.filter((e) => String(e.chart).toLowerCase().startsWith(lower) || String(e.name).toLowerCase().startsWith(lower)).at(0);
  if (!entry) {
    throw new NotFoundError(`No catalog tool "${query}".`, { hint: `Available: ${entries.map((e) => e.chart).join(", ")}` });
  }
  const detail = unwrap(await session.api.get(`deployment/v1/tools/supported/${encodeURIComponent(entry.id)}`).catch(() => entry));
  return { ...entry, ...(detail && typeof detail === "object" ? detail : {}) };
}

const TOOL_NAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const valueMap = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

function schemaProps(schema) {
  if (!schema || typeof schema !== "object") return {};
  return schema.properties && typeof schema.properties === "object" ? schema.properties : schema;
}

/** Rejects unknown keys and values that break the schema's pattern. */
function validateValues(schema, values) {
  const props = schemaProps(schema);
  const keys = Object.keys(props).filter((key) => props[key] && typeof props[key] === "object");
  for (const [key, value] of Object.entries(values)) {
    const field = props[key];
    if (!field || typeof field !== "object") {
      if (keys.length) throw new ToolError(`Unknown setting "${key}".`, { hint: `Available: ${keys.join(", ")}` });
      continue;
    }
    if (field.pattern && !new RegExp(field.pattern).test(String(value))) {
      throw new ToolError(`Invalid ${key}: ${field.patternMessage || `must match ${field.pattern}`}`);
    }
  }
  return keys
    .filter((key) => props[key].required === true && values[key] === undefined && (props[key].default === undefined || props[key].default === "") && (props[key].value === undefined || props[key].value === ""))
    .map((key) => key);
}

/** Summarises the configurable fields of a catalog schema. */
function schemaFields(schema) {
  if (!schema || typeof schema !== "object") return [];
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : schema;
  return Object.entries(props)
    .filter(([, field]) => field && typeof field === "object")
    .map(([key, field]) =>
      compact({
        key,
        type: field.type,
        description: field.description ?? field.title ?? field.label,
        default: field.default ?? field.value,
        required: field.required === true ? true : undefined,
        options: field.enum ?? field.options
      })
    );
}

async function toolValues(session, scope, name) {
  return unwrap(await session.api.get("deployment/v1/tools/values", { query: { name, projectId: scope.projectId, environmentId: scope.environmentId } }));
}

export function register(server, options) {
  defineTool(server, options, {
    name: "list_tool_catalog",
    title: "Tool catalog",
    description: "Lists the managed tools that can be installed (PostgreSQL, MySQL, MongoDB, MSSQL, RabbitMQ, n8n, CloudBeaver, …) with chart name and version.",
    run: async (_args, session) =>
      (await session.listCatalog()).map((e) => compact({ ...pick(e, ["id", "name", "chart", "version", "type"]), summary: shortDescription(e.description) }))
  });

  defineTool(server, options, {
    name: "get_tool_catalog_entry",
    title: "Tool catalog entry",
    description: "Shows one catalog tool with its configurable settings (the keys accepted as install values, their defaults and options) and usage notes.",
    input: { chart: z.string().describe("Chart name (e.g. postgresql, mongodb, n8n), display name, or catalog ID.") },
    run: async (args, session) => {
      const entry = await findCatalogEntry(session, args.chart);
      return {
        ...pick(entry, ["id", "name", "chart", "version", "chartVersion", "type", "description", "howToUse", "port"]),
        settings: schemaFields(entry.schema ?? entry.configSchema ?? entry.values)
      };
    }
  });

  defineTool(server, options, {
    name: "list_tools",
    title: "List installed tools",
    description: "Lists the managed tools installed in an environment with live status, instance type and hosts.",
    input: { ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tools = await withLiveStatus(session, scope, [...(await session.listTools(scope))], "tool");
      const chartNames = tools.length ? await session.chartNames() : undefined;
      return { ...scopeInfo(scope), tools: tools.map((tool) => slimTool(tool, chartNames)) };
    }
  });

  defineTool(server, options, {
    name: "get_tool",
    title: "Get installed tool",
    description: "Shows an installed tool: status, hosts, ports and configured values. Passwords and other credentials are masked.",
    input: { tool: toolArg, ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tool = { ...(await session.tool(scope, args.tool)) };
      await withLiveStatus(session, scope, [tool], "tool");
      const details = await toolValues(session, scope, tool.name).catch(() => null);
      return { ...scopeInfo(scope), tool: slimTool(tool, await session.chartNames()), values: redact(flatToolValues(details) ?? {}) };
    }
  });

  defineTool(server, options, {
    name: "get_tool_connection",
    title: "Get tool credentials",
    description: "Returns an installed tool's connection details including passwords in plain text. Only use when the user explicitly needs the credentials.",
    sensitive: true,
    input: { tool: toolArg, ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tool = await session.tool(scope, args.tool);
      const details = await toolValues(session, scope, tool.name);
      return {
        ...scopeInfo(scope),
        tool: tool.name,
        privateHost: tool.privateHost,
        publicHost: tool.publicHost,
        ports: tool.ports,
        values: flatToolValues(details) ?? details
      };
    }
  });

  // ───────────── Changes ─────────────

  defineTool(server, options, {
    name: "install_tool",
    title: "Install tool",
    kind: "write",
    description:
      "Installs a managed tool (database, queue, n8n, …) from the catalog into an environment. Call get_tool_catalog_entry first to see the settings it accepts and which are required (e.g. passwords). Installation takes a few minutes; follow it with get_tool.",
    input: {
      chart: z.string().describe("Catalog chart, e.g. postgresql, mongodb, n8n."),
      name: z.string().describe("Name for the installed tool, e.g. orders-db: lowercase letters, digits, dashes, max 53, must not contain the chart name."),
      values: valueMap.optional().describe("Settings from get_tool_catalog_entry, key → value (e.g. {\"auth.postgresPassword\": \"…\"})."),
      instance: z.string().optional().describe("Instance type, e.g. small.m."),
      version: z.string().optional().describe("Chart version (default: catalog version)."),
      public: z.boolean().optional().describe("Expose the tool on a public host (default false)."),
      ...scopeShape
    },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const entry = await findCatalogEntry(session, args.chart);
      if (!TOOL_NAME_RE.test(args.name) || args.name.length > 53) throw new ToolError(`Invalid tool name "${args.name}".`, { hint: "Use lowercase letters, digits and dashes (max 53)." });
      if (entry.chart && args.name.includes(entry.chart)) {
        throw new ToolError(`The tool name must not contain the chart name "${entry.chart}".`, { hint: `Try e.g. "orders-db" instead of "orders-${entry.chart}".` });
      }
      if ((await session.listTools(scope)).some((tool) => tool.name === args.name)) throw new ToolError(`A tool named "${args.name}" already exists in ${scope.environment.name}.`);
      const values = args.values ?? {};
      const missing = validateValues(entry.schema, values);
      if (missing.length) throw new ToolError(`Missing required settings: ${missing.join(", ")}.`, { hint: "Ask the user for them (generate strong passwords if they agree) and pass them in values." });
      const body = {
        name: args.name,
        chart: entry.chart,
        version: args.version || entry.version,
        environmentId: scope.environmentId,
        projectId: scope.projectId,
        values,
        exposePublicly: Boolean(args.public)
      };
      if (entry.repository) body.repository = entry.repository;
      if (args.instance) body.instanceType = args.instance;
      await session.api.post("deployment/v1/tools", body);
      return { ...scopeInfo(scope), installing: args.name, chart: entry.chart, version: body.version, next: `Follow progress with get_tool (tool "${args.name}").` };
    }
  });

  defineTool(server, options, {
    name: "update_tool",
    title: "Update tool settings",
    kind: "write",
    idempotent: true,
    description: "Changes settings of an installed tool and/or whether it is publicly exposed. Only the given values change.",
    input: { tool: toolArg, values: valueMap.optional().describe("Settings to change, key → value; settings you leave out keep their current value."), public: z.boolean().optional().describe("Expose publicly (true) or make private (false)."), ...scopeShape },
    run: async (args, session) => {
      if (!Object.keys(args.values ?? {}).length && args.public === undefined) throw new ToolError("Nothing to update.", { hint: "Pass values and/or public." });
      const scope = await session.scope(args);
      const tool = await session.tool(scope, args.tool);
      const details = await toolValues(session, scope, tool.name);
      if (!details?.chart || !details?.version) throw new ToolError("Could not determine the tool's chart and version.");
      if (args.values) validateValues(details.schema, args.values);
      const body = { name: tool.name, chart: details.chart, version: details.version, environmentId: scope.environmentId, projectId: scope.projectId, values: args.values ?? {} };
      if (details.repository) body.repository = details.repository;
      if (args.public !== undefined) body.exposePublicly = args.public;
      await session.api.patch("deployment/v1/tools", body);
      return { ...scopeInfo(scope), updating: tool.name, changed: Object.keys(args.values ?? {}), public: args.public };
    }
  });

  defineTool(server, options, {
    name: "resize_tool",
    title: "Resize tool",
    kind: "write",
    idempotent: true,
    description: "Moves an installed tool to another instance type (see get_pricing_catalog). The tool restarts. If it reports TOOL_BUSY, a previous change is still rolling out: retry later.",
    input: {
      tool: toolArg,
      instance: z.string().describe("Instance type, e.g. medium.m."),
      fields: z.array(z.string()).optional().describe("Resource settings to change (default: detected from the tool's schema)."),
      ...scopeShape
    },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tool = await session.tool(scope, args.tool);
      let fields = args.fields ?? [];
      if (!fields.length) {
        const details = await toolValues(session, scope, tool.name);
        const props = schemaProps(details?.schema);
        fields = Object.keys(props).filter((key) => props[key]?.resource);
        if (!fields.length) fields = Object.keys(flatToolValues(details) ?? {}).filter((key) => /resources$/i.test(key));
        if (!fields.length) throw new ToolError("Could not detect the tool's resource settings.", { hint: 'Pass fields, e.g. ["mongodb.primary.resources"].' });
      }
      await session.api.patch("deployment/v1/tools/resize", { name: tool.name, environmentId: scope.environmentId, projectId: scope.projectId, resources: Object.fromEntries(fields.map((field) => [field, args.instance])) });
      return { ...scopeInfo(scope), resizing: tool.name, instance: args.instance, fields };
    }
  });

  defineTool(server, options, {
    name: "control_tool",
    title: "Start or stop tool",
    kind: "write",
    idempotent: true,
    description: "Stops an installed tool (keeps its data) or starts it again.",
    input: { tool: toolArg, action: z.enum(["start", "stop"]).describe("start resumes a stopped tool, stop scales it to zero replicas."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tool = await session.tool(scope, args.tool);
      await session.api.patch("deployment/v1/tools/pause-resume", { name: tool.name, environmentId: scope.environmentId, projectId: scope.projectId, action: args.action === "stop" ? "pause" : "resume" });
      return { ...scopeInfo(scope), tool: tool.name, status: args.action === "stop" ? "stopping" : "starting" };
    }
  });

  defineTool(server, options, {
    name: "delete_tool",
    title: "Delete tool",
    kind: "destructive",
    description: "Permanently deletes an installed tool AND its data volumes (databases are lost). Ask the user before calling.",
    input: { tool: toolArg, ...confirmShape("tool"), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tool = await session.tool(scope, args.tool);
      requireConfirm(args, tool.name, "tool");
      await session.api.delete("deployment/v1/tools", { body: { name: tool.name, environmentId: scope.environmentId, projectId: scope.projectId } });
      return { ...scopeInfo(scope), deleted: tool.name };
    }
  });
}
