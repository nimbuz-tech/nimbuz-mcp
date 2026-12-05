// Builds deployment (app / cron job) request bodies from tool arguments.
// Mirrors nimbuz-cli/src/lib/spec.js; keep the two in step.
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { unwrap } from "./client.js";
import { ToolError } from "./errors.js";

export const APP_NAME_RE = /^[a-z0-9-]{3,40}$/;
export const RESOURCE_NAME_RE = /^[a-zA-Z0-9-]{3,50}$/;

const APP_KEYS = ["replicas", "instanceType", "installCommand", "buildCommand", "startCommand", "storage"];
const SOURCE_KEYS = ["type", "gitUrl", "s3FileKey", "vcsAutoDeploy", "folderPath", "dockerFileName"];
const ARCHIVE_TYPES = { ".zip": "application/zip", ".tar": "application/x-tar", ".tgz": "application/gzip", ".gz": "application/gzip" };

/** Normalizes a repository reference (URL, git@ URL, owner/repo) into an https clone URL. */
export function normalizeRepo(repo) {
  let value = String(repo).trim();
  let branch;
  const branchMatch = value.match(/\s+-b\s+(\S+)$/);
  if (branchMatch) {
    branch = branchMatch[1];
    value = value.slice(0, branchMatch.index).trim();
  }
  const ssh = value.match(/^git@([^:]+):(.+)$/);
  if (ssh) value = `https://${ssh[1]}/${ssh[2]}`;
  else if (/^[\w.-]+\/[\w.-]+$/.test(value)) value = `https://github.com/${value}`;
  else if (/^(github\.com|gitlab\.com|bitbucket\.org)\//.test(value)) value = `https://${value}`;
  value = value.replace(/\/+$/, "");
  if (!value.endsWith(".git")) value = `${value}.git`;
  if (!/^https:\/\/(www\.)?(github\.com|gitlab\.com|bitbucket\.org)\//.test(value.replace(/^https:\/\/[^@]+@/, "https://"))) {
    throw new ToolError(`Unsupported repository "${repo}".`, { hint: "Use a GitHub, GitLab or Bitbucket https URL, or owner/repo for GitHub." });
  }
  return { url: value, branch };
}

/** "https://host/owner/repo.git -b main" → { repo, branch } (credentials stripped). */
export function parseGitUrl(gitUrl) {
  if (!gitUrl) return {};
  const match = String(gitUrl).match(/^(\S+)(?:\s+-b\s+(\S+))?/);
  return { repo: match?.[1]?.replace(/^https:\/\/[^@]+@/, "https://"), branch: match?.[2] };
}

function pickKnown(object, keys) {
  const result = {};
  for (const key of keys) if (object?.[key] !== undefined && object?.[key] !== null) result[key] = object[key];
  return result;
}

export const knownSource = (deployment) => pickKnown(deployment?.sourceCode, SOURCE_KEYS);
export const currentSecrets = (deployment) => deployment?.secret ?? deployment?.secrets ?? {};

/** { min, max } | false → the API's hpa block. */
export function autoscaleBody(autoscale) {
  if (autoscale === undefined) return undefined;
  if (autoscale === false || autoscale === null) return { hpaEnabled: false };
  const min = Number(autoscale.min);
  const max = Number(autoscale.max);
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min) throw new ToolError("autoscale needs whole numbers with 1 <= min <= max.");
  return { hpaEnabled: true, hpaMinReplicas: min, hpaMaxReplicas: max };
}

/** Uploads a local .zip/.tar via the pre-signed artifact URL; returns the S3 key. */
export async function uploadArchive(session, scope, file) {
  const local = path.resolve(file);
  const ext = path.extname(local).toLowerCase();
  const contentType = ARCHIVE_TYPES[ext];
  if (!contentType) throw new ToolError(`Unsupported archive type "${ext || path.basename(local)}".`, { hint: "Use a .zip or .tar file." });
  const info = await stat(local).catch(() => {
    throw new ToolError(`Archive not found: ${local}`, { hint: "Pass an absolute path on the machine running the MCP server." });
  });
  // The endpoint really is spelled "artificat".
  const presign = unwrap(
    await session.api.get("deployment/v1/artificat", {
      query: { fileExtension: ext.slice(1), fileName: path.basename(local), fileSize: info.size, environmentId: scope.environmentId, projectId: scope.projectId }
    })
  );
  const uploadUrl = presign?.uploadUrl;
  const key = presign?.s3FileKey || presign?.s3Key;
  if (!uploadUrl || !key) throw new ToolError("The API did not return an upload URL for the archive.");
  const response = await fetch(uploadUrl, { method: "PUT", body: await readFile(local), headers: { "Content-Type": presign.contentType || contentType } });
  if (!response.ok) throw new ToolError(`Uploading the archive failed with HTTP ${response.status}.`);
  return key;
}

/**
 * sourceCode block from { repo, branch, archive, dir, dockerfile, autoDeploy }.
 * Returns undefined when no repo/archive is given.
 */
export async function sourceCodeBody(session, scope, source = {}) {
  if (source.archive) {
    return { type: "file", s3FileKey: await uploadArchive(session, scope, source.archive), folderPath: source.dir ?? "", dockerFileName: source.dockerfile ?? "" };
  }
  if (source.repo) {
    const { url, branch } = normalizeRepo(source.repo);
    return {
      type: "vcs",
      gitUrl: `${url} -b ${source.branch || branch || "main"}`,
      vcsAutoDeploy: Boolean(source.autoDeploy),
      folderPath: source.dir ?? "",
      dockerFileName: source.dockerfile ?? ""
    };
  }
  return undefined;
}

const clean = (object) => {
  const result = Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  return Object.keys(result).length ? result : undefined;
};

/** POST deployment/v1/deployments body. */
export async function createAppBody(session, scope, args) {
  const sourceCode = await sourceCodeBody(session, scope, args);
  if (!sourceCode) throw new ToolError("No source given.", { hint: 'Pass "repo" (and optionally "branch") or "archive" (a local .zip/.tar path).' });
  const hpa = autoscaleBody(args.autoscale) ?? { hpaEnabled: false };
  const body = {
    name: args.name,
    projectId: scope.projectId,
    environmentId: scope.environmentId,
    sourceCode,
    application: clean({
      instanceType: args.instance ?? "small.m",
      replicas: hpa.hpaEnabled ? undefined : args.replicas ?? 1,
      installCommand: args.installCommand,
      buildCommand: args.buildCommand,
      startCommand: args.startCommand,
      storage: args.storage
    }),
    network: clean({ port: args.port ?? 80, healthEndpoint: args.healthPath }),
    config: { name: "", path: "", data: "" },
    hpa
  };
  if (args.env && Object.keys(args.env).length) body.environment = args.env;
  if (args.secrets && Object.keys(args.secrets).length) body.secret = args.secrets;
  return body;
}

/**
 * PUT deployment/v1/deployments/{id} body with only what changed. `current` is the
 * deployment as returned by the API; blocks the API replaces whole are merged with it.
 */
export async function updateAppBody(session, scope, args, current) {
  const body = { projectId: scope.projectId, environmentId: scope.environmentId };
  const sourceCode = await sourceCodeBody(session, scope, args);
  if (sourceCode) body.sourceCode = sourceCode;
  else if (args.branch) {
    if (current?.sourceCode?.type !== "vcs") throw new ToolError('"branch" only applies to apps built from Git.');
    body.sourceCode = { ...knownSource(current), gitUrl: `${parseGitUrl(current.sourceCode.gitUrl).repo} -b ${args.branch}` };
  }
  if (!sourceCode && current?.sourceCode && (args.dir !== undefined || args.dockerfile !== undefined || args.autoDeploy !== undefined)) {
    body.sourceCode = {
      ...(body.sourceCode ?? knownSource(current)),
      ...(args.dir !== undefined ? { folderPath: args.dir } : {}),
      ...(args.dockerfile !== undefined ? { dockerFileName: args.dockerfile } : {}),
      ...(args.autoDeploy !== undefined ? { vcsAutoDeploy: args.autoDeploy } : {})
    };
  }
  const hpa = autoscaleBody(args.autoscale);
  const application = clean({
    instanceType: args.instance,
    replicas: hpa?.hpaEnabled ? undefined : args.replicas,
    installCommand: args.installCommand,
    buildCommand: args.buildCommand,
    startCommand: args.startCommand,
    storage: args.storage
  });
  if (application) body.application = { ...pickKnown(current?.application, APP_KEYS), ...application };
  if (hpa) {
    body.hpa = hpa;
    if (hpa.hpaEnabled && body.application) delete body.application.replicas;
  }
  const network = clean({ port: args.port, healthEndpoint: args.healthPath });
  if (network) body.network = clean({ port: current?.network?.port, healthEndpoint: current?.network?.healthEndpoint, ...network });
  return body;
}

export function hasChanges(body) {
  return Object.keys(body).some((key) => !["projectId", "environmentId"].includes(key));
}

/** Merges new KEY=VALUE pairs into the current map and drops `unset` keys. */
export function mergeVars(current, { set = {}, unset = [], replace = false } = {}) {
  const next = replace ? { ...set } : { ...(current ?? {}), ...set };
  for (const key of unset) delete next[key];
  return next;
}
