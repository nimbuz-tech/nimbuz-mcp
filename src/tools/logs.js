import { z } from "zod";

import { unwrap } from "../core/client.js";
import { ToolError } from "../core/errors.js";
import { parseTime } from "../core/util.js";
import { fetchReleases } from "../core/workloads.js";
import { defineTool, scopeInfo, scopeShape } from "./define.js";

const MAX_PAGE = 300;
const MAX_LINE = 2000;

async function fetchPage(session, request, page) {
  const data = unwrap(await session.api.post("logs/v1/logs", { ...request, page }));
  return { logs: Array.isArray(data?.logs) ? data.logs : [], totalPages: Number(data?.totalPages) || 1, totalItems: data?.totalItems };
}

function lineTime(line) {
  const match = String(line).match(/^(\d{4}-\d{2}-\d{2}T[^\s]+)/);
  const time = match ? Date.parse(match[1]) : NaN;
  return Number.isNaN(time) ? null : time;
}

/**
 * The docs say pages are oldest-first, but the service returns newest-first; detect it.
 * Returns null when the timestamps can't tell (fewer than two, or all equal).
 */
export function isNewestFirst(lines) {
  const times = lines.map(lineTime).filter((t) => t !== null);
  if (times.length < 2 || times[0] === times[times.length - 1]) return null;
  return times[0] > times[times.length - 1];
}

/** Returns the most recent `tail` lines in chronological order, plus the window's total. */
export async function fetchTail(session, request, tail) {
  const first = await fetchPage(session, request, 1);
  const collected = [];
  const newestFirst = isNewestFirst(first.logs);
  // A single page whose order can't be detected (e.g. a burst logged in the same millisecond) is kept as served.
  if (newestFirst === null && first.totalPages <= 1) return { lines: first.logs.slice(-tail), totalItems: first.totalItems };
  if (newestFirst !== false) {
    for (let page = 1; page <= first.totalPages && collected.length < tail; page += 1) {
      collected.push(...(page === 1 ? first : await fetchPage(session, request, page)).logs);
    }
    return { lines: collected.slice(0, tail).reverse(), totalItems: first.totalItems };
  }
  for (let page = first.totalPages; page >= 1 && collected.length < tail; page -= 1) {
    collected.unshift(...(page === 1 ? first : await fetchPage(session, request, page)).logs);
  }
  return { lines: collected.slice(-tail), totalItems: first.totalItems };
}

async function buildJob(session, scope, name, releaseId) {
  const app = await session.app(scope, name);
  const { releases } = await fetchReleases(session, app.id || app.deploymentId, { limit: releaseId ? 100 : 1 });
  const release = releaseId ? releases.find((r) => r.id === releaseId || r.releaseId === releaseId) : releases[0];
  if (!release) throw new ToolError(releaseId ? `Release ${releaseId} not found for ${app.name}.` : `${app.name} has no builds yet.`, { hint: "See list_releases." });
  const jobName = release.jobName || release.buildJobName || release.job?.name;
  if (!jobName) throw new ToolError("This release has no build job logs.");
  return { app: app.name, jobName, release: { id: release.id ?? release.releaseId, status: release.status, createdAt: release.createdAt } };
}

export function register(server, options) {
  defineTool(server, options, {
    name: "get_logs",
    title: "Get logs",
    description:
      "Returns the most recent log lines (oldest first) of an app, managed tool or cron job run. Set build=true for the latest build's logs (build failures). Narrow with since/from/to and grep.",
    input: {
      name: z.string().describe("App, tool or cron job run name."),
      ...scopeShape,
      build: z.boolean().optional().describe("Return build logs of the latest release instead of runtime logs (apps only)."),
      release: z.string().optional().describe("Build logs of this release ID (see list_releases). Implies build=true."),
      since: z.string().optional().describe('Relative window ending now, e.g. "15m", "1h", "24h", "7d" (default 15m). Ignored for build logs.'),
      from: z.string().optional().describe("Window start, ISO-8601 or relative (e.g. 2h). Use with `to` instead of `since`."),
      to: z.string().optional().describe("Window end, ISO-8601 or relative (default now)."),
      grep: z.string().optional().describe("Only lines containing this text (e.g. ERROR). Ignored for build logs."),
      lines: z.number().int().min(1).max(1000).optional().describe("How many recent lines to return (default 100, max 1000)."),
      timeZone: z.string().optional().describe("IANA time zone for timestamps (default: the server's time zone).")
    },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const tail = args.lines ?? 100;
      const timeZone = args.timeZone || options.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const wantsBuild = Boolean(args.build || args.release);
      const target = wantsBuild ? await buildJob(session, scope, args.name, args.release) : { name: args.name };
      const request = {
        environmentId: scope.environmentId,
        logType: wantsBuild ? "job" : "application",
        name: wantsBuild ? target.jobName : args.name,
        limit: Math.min(MAX_PAGE, tail),
        timeZone
      };
      let window;
      if (!wantsBuild) {
        if (args.from || args.to) {
          request.fromTimestamp = (parseTime(args.from, "from") ?? new Date(Date.now() - 3_600_000)).toISOString();
          request.toTimestamp = (parseTime(args.to, "to") ?? new Date()).toISOString();
          window = `${request.fromTimestamp} → ${request.toTimestamp}`;
        } else {
          request.timeRange = args.since || "15m";
          window = `last ${request.timeRange}`;
        }
        if (args.grep) request.keyword = args.grep;
      }
      const { lines, totalItems } = await fetchTail(session, request, tail);
      return {
        ...scopeInfo(scope),
        name: args.name,
        logType: request.logType,
        ...(wantsBuild ? { buildJob: target.jobName, release: target.release } : { window, grep: args.grep }),
        returned: lines.length,
        totalInWindow: totalItems,
        note: lines.length ? undefined : wantsBuild ? "No build log lines." : `No log lines in the ${window}${args.grep ? ` matching "${args.grep}"` : ""}. Try a longer window.`,
        lines: lines.map((line) => (String(line).length > MAX_LINE ? `${String(line).slice(0, MAX_LINE)}…` : line))
      };
    }
  });
}
