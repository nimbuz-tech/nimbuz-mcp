// Shared helpers for registering tools.
import { z } from "zod";

import { ToolError, errorText } from "../core/errors.js";
import { toResult } from "../core/format.js";
import { Session } from "../core/session.js";

export const scopeShape = {
  project: z.string().optional().describe("Project name or ID. Defaults to NIMBUZ_PROJECT, the `nimbuz use` context, or the only project."),
  environment: z.string().optional().describe("Environment name (e.g. production) or ID (env-…). Defaults to NIMBUZ_ENV, the `nimbuz use` context, or the only environment.")
};

/** Scope fields as returned to the model, so it can see which project/env was used. */
export function scopeInfo(scope) {
  return { project: scope.project.name, environment: scope.environment.name, environmentId: scope.environmentId };
}

/** Input for tools that can wait for a rollout. */
export const waitShape = {
  waitSeconds: z
    .number()
    .int()
    .min(0)
    .max(600)
    .optional()
    .describe("Wait up to this many seconds for the rollout to finish (default 0 = return immediately). Builds usually take 1-5 minutes; check later with get_app_status.")
};

/** `confirm` argument for destructive tools: must repeat the resource's name. */
export function confirmShape(what) {
  return { confirm: z.string().describe(`Type the exact ${what} name to confirm. Ask the user first: this cannot be undone.`) };
}

export function requireConfirm(args, name, what) {
  if (String(args.confirm ?? "").trim() !== String(name)) {
    throw new ToolError(`Not confirmed: "confirm" must be the ${what} name "${name}".`, { hint: `Ask the user to confirm deleting ${what} "${name}", then call again with confirm: "${name}".`, code: "CONFIRMATION_REQUIRED" });
  }
}

/** Sends MCP progress notifications when the client asked for them (progressToken). */
export function progressReporter(extra) {
  const token = extra?._meta?.progressToken;
  let step = 0;
  return (message) => {
    if (token === undefined || !extra?.sendNotification) return;
    step += 1;
    extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: step, message } }).catch(() => {});
  };
}

const ANNOTATIONS = {
  read: { readOnlyHint: true, openWorldHint: true },
  write: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  destructive: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
};

/**
 * Registers a tool unless the server options exclude it.
 *
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {object} options server options
 * @param {object} spec
 * @param {string} spec.name
 * @param {string} spec.title
 * @param {string} spec.description
 * @param {Record<string, import("zod").ZodType>} [spec.input]
 * @param {"read"|"write"|"destructive"} [spec.kind]
 * @param {boolean} [spec.sensitive] returns secrets: only registered with NIMBUZ_MCP_ALLOW_SECRETS=true
 * @param {boolean} [spec.auth] whether a token is required (default true)
 * @param {(args: any, session: Session, extra: any) => Promise<any>} spec.run
 */
export function defineTool(server, options, { name, title, description, input = {}, kind = "read", sensitive = false, auth = true, idempotent, run }) {
  if (options.readOnly && kind !== "read") return false;
  if (sensitive && !options.allowSecrets) return false;
  const annotations = { title, ...ANNOTATIONS[kind] };
  if (idempotent !== undefined && kind !== "read") annotations.idempotentHint = idempotent;
  server.registerTool(name, { title, description, inputSchema: input, annotations }, async (args, extra) => {
    try {
      const session = new Session(options);
      if (auth) session.requireAuth();
      const data = await run(args ?? {}, session, extra);
      return toResult(data, { maxChars: options.maxChars });
    } catch (error) {
      options.log?.(`${name} failed: ${error?.stack || error}`);
      return { isError: true, content: [{ type: "text", text: errorText(error) }] };
    }
  });
  return true;
}
