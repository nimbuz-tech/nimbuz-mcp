// Turns API data into compact tool results the model can read cheaply.
import { formatBytes, formatMillicores } from "./util.js";

export const DEFAULT_MAX_CHARS = 25_000;

/** Builds an MCP tool result from any JSON value, truncating very large output. */
export function toResult(data, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  let text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  if (text === undefined) text = "null";
  if (text.length > 4000 && typeof data !== "string") text = JSON.stringify(data);
  if (text.length > maxChars) {
    const cut = text.length - maxChars;
    text = `${text.slice(0, maxChars)}\n…[truncated ${cut} characters — narrow the request (filters, a shorter time range, fewer lines) or page through it]`;
  }
  return { content: [{ type: "text", text }] };
}

// ───────────── Metrics ─────────────

function series(ts) {
  const result = ts?.data?.result ?? ts?.result ?? [];
  const first = Array.isArray(result) ? result[0] : null;
  if (first?.values) return first.values.map(([, value]) => Number(value)).filter(Number.isFinite);
  if (first?.value) return [Number(first.value[1])].filter(Number.isFinite);
  return [];
}

function latest(ts) {
  return series(ts).at(-1);
}

function unitFormat(type, value) {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return type === "cpu" ? formatMillicores(value) : formatBytes(value);
}

/**
 * Summarises a Prometheus-style metric set ({usageRange, request, limit}) into
 * human-readable numbers instead of a raw time series.
 */
export function summarizeMetric(type, set) {
  const values = series(set?.usageRange ?? set?.usage);
  const request = latest(set?.request);
  const limit = latest(set?.limit);
  if (!values.length && request === undefined && limit === undefined) return { type, data: "no data in this window" };
  const current = values.at(-1);
  const max = values.length ? Math.max(...values) : undefined;
  const min = values.length ? Math.min(...values) : undefined;
  const avg = values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : undefined;
  const out = {
    type,
    unit: type === "cpu" ? "millicores" : "bytes",
    current: unitFormat(type, current),
    avg: unitFormat(type, avg),
    min: unitFormat(type, min),
    max: unitFormat(type, max),
    request: unitFormat(type, request),
    limit: unitFormat(type, limit),
    samples: values.length
  };
  if (limit && current !== undefined) out.currentPercentOfLimit = Math.round((current / limit) * 100);
  if (limit && max !== undefined) out.maxPercentOfLimit = Math.round((max / limit) * 100);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}
