// Read-only access to the Nimbuz CLI's saved session (~/.nimbuz-cli/config.json), so a
// single `nimbuz login` serves both the CLI and the MCP server. This module never writes.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ToolError } from "./errors.js";

export const API_PRESETS = {
  prod: "https://api.nimbuz.tech",
  production: "https://api.nimbuz.tech",
  dev: "https://api.dev.nimbuz.tech",
  development: "https://api.dev.nimbuz.tech",
  local: "http://localhost:8080"
};

export const DEFAULT_API_URL = API_PRESETS.prod;

export function resolveApiUrl(value) {
  if (!value) return undefined;
  const url = API_PRESETS[String(value).toLowerCase()] || String(value);
  if (!/^https?:\/\//i.test(url)) throw new ToolError(`Invalid API URL "${value}". Use a full https:// URL.`);
  return url.replace(/\/+$/, "");
}

export function configDir(env = process.env) {
  return env.NIMBUZ_CONFIG_DIR || path.join(os.homedir(), ".nimbuz-cli");
}

/**
 * Loads the active CLI profile. Returns {} when there is no config file.
 * Read on every tool call so a fresh `nimbuz login` is picked up without a restart.
 */
export function loadCliProfile({ dir, profile } = {}) {
  const file = path.join(dir ?? configDir(), "config.json");
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (error instanceof SyntaxError) throw new ToolError(`The Nimbuz CLI config is not valid JSON: ${file}`, { hint: "Fix or delete it, then run `nimbuz login`." });
    throw error;
  }
  if (raw?.version === 2 && raw.profiles) {
    const name = profile || raw.currentProfile || "default";
    return raw.profiles[name] ?? {};
  }
  // The v0.1 flat format only held a password-login token, which the API no longer accepts.
  return {};
}
