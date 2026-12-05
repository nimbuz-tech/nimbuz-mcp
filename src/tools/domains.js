import { z } from "zod";

import { unwrap } from "../core/client.js";
import { ToolError } from "../core/errors.js";
import { asArray, compact, pick } from "../core/util.js";
import { confirmShape, defineTool, requireConfirm, scopeInfo, scopeShape } from "./define.js";

const workloadArg = z.string().describe("App or tool name.");

/** "https://Shop.example.com/x" → "shop.example.com" */
function cleanHost(value) {
  const host = String(value).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "");
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) throw new ToolError(`"${value}" is not a valid host name.`);
  return host;
}

const domainRows = (data) =>
  asArray(data?.domains ?? data).map((d) =>
    compact({ ...pick(d, ["host", "status", "certStatus", "failureReason"]), dnsRecords: String(d.status).toUpperCase() === "VERIFIED" ? undefined : d.dns || d.dnsInstructions || d.instructions })
  );

export function register(server, options) {
  defineTool(server, options, {
    name: "list_domains",
    title: "List domains",
    description:
      "Without `name`: lists the public endpoints (hosts) of every app and tool in the environment. With `name`: shows that workload's default host, basic-auth setting and custom domains with DNS/certificate status and the DNS records still needed.",
    input: { name: z.string().optional().describe("App or tool name."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      if (!args.name) {
        const rows = asArray(unwrap(await session.api.get("deployment/v1/endpoints/list", { query: { projectId: scope.projectId, environmentId: scope.environmentId } })));
        return {
          ...scopeInfo(scope),
          endpoints: rows.map((r) =>
            compact({ name: r.name, kind: r.deploymentId ? "app" : "tool", host: r.host && !/^https?:\/\/(null|undefined)?$/.test(r.host) ? r.host : undefined, status: r.status })
          )
        };
      }
      const data = unwrap(await session.api.get("deployment/v1/endpoints", { query: { name: args.name, projectId: scope.projectId, environmentId: scope.environmentId } }));
      return {
        ...scopeInfo(scope),
        name: args.name,
        defaultHost: data?.host || data?.domain,
        reachability: data?.status,
        basicAuth: data?.authentication ? { enabled: true, username: data.authentication.username } : { enabled: false },
        customDomains: asArray(data?.domains).map((d) =>
          compact({ ...pick(d, ["host", "status", "certStatus", "lastCheckedAt", "failureReason"]), dnsRecords: String(d.status).toUpperCase() === "VERIFIED" ? undefined : d.dns || d.dnsInstructions || d.instructions })
        )
      };
    }
  });

  // ───────────── Changes ─────────────

  defineTool(server, options, {
    name: "expose_app",
    title: "Expose publicly",
    kind: "write",
    description: "Gives an app or tool a public https host (*.nimbuz.app), optionally protected with HTTP basic auth.",
    input: {
      name: workloadArg,
      basicAuth: z.object({ username: z.string(), password: z.string() }).optional().describe("Protect the host with basic auth."),
      ...scopeShape
    },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const body = { service: args.name, environmentId: scope.environmentId, projectId: scope.projectId, customDns: false };
      if (args.basicAuth) body.authentication = args.basicAuth;
      const data = unwrap(await session.api.post("deployment/v1/endpoints", body));
      const host = data?.host || data?.domain;
      return compact({ ...scopeInfo(scope), name: args.name, url: host ? `https://${String(host).replace(/^https?:\/\//, "")}` : undefined, basicAuth: args.basicAuth ? { username: args.basicAuth.username } : undefined });
    }
  });

  defineTool(server, options, {
    name: "add_custom_domain",
    title: "Add custom domain",
    kind: "write",
    description: "Attaches a custom domain (e.g. shop.example.com) to an app or tool and returns the DNS records the user must create. After DNS is updated, call verify_custom_domain. Up to 5 domains per workload.",
    input: { name: workloadArg, host: z.string().describe("Domain, e.g. shop.example.com."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const host = cleanHost(args.host);
      const data = unwrap(await session.api.post("deployment/v1/endpoints", { service: args.name, environmentId: scope.environmentId, projectId: scope.projectId, customDns: true, customDnsHost: host }));
      const domains = domainRows(data);
      return { ...scopeInfo(scope), name: args.name, host, domain: domains.find((d) => d.host === host) ?? domains[0] ?? data, next: "Create the DNS records, then call verify_custom_domain." };
    }
  });

  defineTool(server, options, {
    name: "verify_custom_domain",
    title: "Verify custom domain",
    kind: "write",
    idempotent: true,
    description: "Re-checks the DNS of a workload's custom domains (or one host) and issues the TLS certificate once DNS is correct.",
    input: { name: workloadArg, host: z.string().optional().describe("Only this domain."), ...scopeShape },
    run: async (args, session) => {
      const scope = await session.scope(args);
      const body = { name: args.name, environmentId: scope.environmentId, projectId: scope.projectId };
      if (args.host) body.customDnsHost = cleanHost(args.host);
      const data = unwrap(await session.api.post("deployment/v1/endpoints/custom-domain/verify", body));
      return { ...scopeInfo(scope), name: args.name, domains: domainRows(data) };
    }
  });

  defineTool(server, options, {
    name: "remove_custom_domain",
    title: "Remove custom domain",
    kind: "destructive",
    description: "Detaches a custom domain from an app or tool. Ask the user before calling.",
    input: { name: workloadArg, host: z.string().describe("Domain to remove."), ...confirmShape("domain (host)"), ...scopeShape },
    run: async (args, session) => {
      const host = cleanHost(args.host);
      requireConfirm(args, host, "domain");
      const scope = await session.scope(args);
      await session.api.delete("deployment/v1/endpoints/custom-domain", { body: { name: args.name, environmentId: scope.environmentId, projectId: scope.projectId, customDnsHost: host } });
      return { ...scopeInfo(scope), name: args.name, removed: host };
    }
  });

  defineTool(server, options, {
    name: "unexpose_app",
    title: "Remove public endpoint",
    kind: "destructive",
    description:
      "Removes the default *.nimbuz.app host of an app or tool (custom domains keep working), or with all=true the whole public endpoint including custom domains. Ask the user before calling.",
    input: { name: workloadArg, all: z.boolean().optional().describe("Also remove all custom domains."), ...confirmShape("app or tool"), ...scopeShape },
    run: async (args, session) => {
      requireConfirm(args, args.name, "app or tool");
      const scope = await session.scope(args);
      const body = { name: args.name, environmentId: scope.environmentId, projectId: scope.projectId };
      await session.api.delete(args.all ? "deployment/v1/endpoints" : "deployment/v1/endpoints/default-domain", { body });
      return { ...scopeInfo(scope), name: args.name, removed: args.all ? "public endpoint and custom domains" : "default host" };
    }
  });
}
