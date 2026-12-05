// Server options, normally read from environment variables.
import { readFileSync } from "node:fs";

import { DEFAULT_MAX_CHARS } from "./core/format.js";

export const TOOLSETS = ["projects", "apps", "tools", "domains", "ai", "cron", "logs", "metrics", "billing"];
export const DEFAULT_TOOLSETS = ["projects", "apps", "tools", "logs", "metrics"];

export const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function bool(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? "").trim());
}

/** Parses "apps,logs" / "all" / "default,billing" into a Set of toolset names. */
export function parseToolsets(value) {
  const text = String(value ?? "").trim();
  if (!text) return new Set(DEFAULT_TOOLSETS);
  const result = new Set();
  for (const part of text.split(/[\s,]+/).filter(Boolean).map((p) => p.toLowerCase())) {
    if (part === "all") TOOLSETS.forEach((t) => result.add(t));
    else if (part === "default") DEFAULT_TOOLSETS.forEach((t) => result.add(t));
    else if (TOOLSETS.includes(part)) result.add(part);
    else throw new Error(`Unknown toolset "${part}" in NIMBUZ_MCP_TOOLSETS. Valid: all, default, ${TOOLSETS.join(", ")}.`);
  }
  return result;
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {object} overrides values that win over the environment (used by tests and embedders)
 */
export function optionsFromEnv(env = process.env, overrides = {}) {
  const debug = bool(env.NIMBUZ_DEBUG);
  return {
    apiUrl: env.NIMBUZ_API_URL,
    apiKey: env.NIMBUZ_API_KEY?.trim() || undefined,
    accountId: env.NIMBUZ_ACCOUNT_ID,
    configDir: env.NIMBUZ_CONFIG_DIR,
    profile: env.NIMBUZ_PROFILE,
    project: env.NIMBUZ_PROJECT,
    environment: env.NIMBUZ_ENV || env.NIMBUZ_ENVIRONMENT,
    toolsets: parseToolsets(env.NIMBUZ_MCP_TOOLSETS),
    readOnly: bool(env.NIMBUZ_MCP_READ_ONLY),
    allowSecrets: bool(env.NIMBUZ_MCP_ALLOW_SECRETS),
    maxChars: Number(env.NIMBUZ_MCP_MAX_CHARS) || DEFAULT_MAX_CHARS,
    timeZone: env.NIMBUZ_TIMEZONE || env.TZ,
    userAgent: `nimbuz-mcp/${VERSION}`,
    // Diagnostics go to stderr only: stdout carries the MCP protocol.
    log: debug ? (line) => process.stderr.write(`[nimbuz-mcp] ${line}\n`) : undefined,
    ...overrides
  };
}
