import { ToolError } from "./errors.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return UUID_RE.test(String(value ?? "").trim());
}

export function isEnvId(value) {
  return /^env-[a-z0-9]+$/i.test(String(value ?? "").trim());
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error("aborted"));
      },
      { once: true }
    );
  });
}

/** "15m" | "1h" | "7d" | "30s" | "2w" -> milliseconds. */
export function parseDuration(value, label = "duration") {
  const match = String(value ?? "")
    .trim()
    .match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/i);
  if (!match) throw new ToolError(`Invalid ${label} "${value}". Use a value like 30s, 15m, 1h, 7d.`);
  const factor = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2].toLowerCase()];
  return Number(match[1]) * factor;
}

/** Parses an ISO date or a relative duration ("1h" = 1 hour ago). */
export function parseTime(value, label = "time") {
  if (value === undefined || value === null || value === "") return undefined;
  const text = String(value).trim();
  if (text === "now") return new Date();
  if (/^\d+(?:\.\d+)?\s*(ms|s|m|h|d|w)$/i.test(text)) return new Date(Date.now() - parseDuration(text, label));
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) {
    throw new ToolError(`Invalid ${label} "${value}". Use ISO-8601 (2026-11-05T08:00:00Z) or a relative value (1h).`);
  }
  return date;
}

/** Finds the array inside the many list shapes the services return. */
export function asArray(value, ...nestedKeys) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== "object") return [];
  for (const key of [...nestedKeys, "items", "data", "results", "records", "list"]) {
    if (Array.isArray(value[key])) return value[key];
  }
  const values = Object.values(value);
  if (values.length && values.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
    return Object.entries(value).map(([key, item]) => ({ id: key, ...item }));
  }
  return [];
}

/** Returns a copy without undefined, null and empty-string values. */
export function compact(object) {
  return Object.fromEntries(Object.entries(object ?? {}).filter(([, value]) => value !== undefined && value !== null && value !== ""));
}

/** Copies the listed keys (dotted paths allowed, last segment becomes the key unless renamed with "a.b:alias"). */
export function pick(object, keys) {
  const result = {};
  for (const spec of keys) {
    const [path, alias] = spec.split(":");
    const value = path.split(".").reduce((current, key) => current?.[key], object);
    if (value !== undefined && value !== null && value !== "") result[alias ?? path.split(".").at(-1)] = value;
  }
  return result;
}

export function formatBytes(bytes, digits = 1) {
  const value = Number(bytes);
  if (!Number.isFinite(value)) return undefined;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let index = 0;
  let current = Math.abs(value);
  while (current >= 1024 && index < units.length - 1) {
    current /= 1024;
    index += 1;
  }
  return `${value < 0 ? "-" : ""}${current.toFixed(index === 0 ? 0 : digits)} ${units[index]}`;
}

export function formatMillicores(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  if (n >= 1000) return `${(n / 1000).toFixed(2)} vCPU`;
  return `${n.toFixed(n < 10 ? 1 : 0)}m`;
}

/** Sorts a copy newest first by createdAt (or the given key). */
export function newestFirst(items, key = "createdAt") {
  return [...items].sort((a, b) => new Date(b?.[key] ?? 0) - new Date(a?.[key] ?? 0));
}

const STATUS_CLASSES = {
  ok: ["success", "succeeded", "active", "running", "deployed", "verified", "issued", "enabled", "healthy", "ready", "completed", "complete", "connected", "stopped", "paused", "suspended"],
  progress: ["initiated", "building", "deploying", "pending", "queued", "starting", "updating", "in progress", "in_progress", "provisioning", "installing", "creating", "restarting", "rolling", "new", "stopping", "pausing", "deleting"]
};

/** "ok" | "progress" | "error" | "unknown" for a workload status string. */
export function statusClass(status) {
  const value = String(status ?? "").trim().toLowerCase();
  if (!value) return "unknown";
  for (const [name, list] of Object.entries(STATUS_CLASSES)) if (list.includes(value)) return name;
  if (/fail|error|timeout|crash|backoff|oom/.test(value)) return "error";
  if (/ing$/.test(value)) return "progress";
  return "unknown";
}
