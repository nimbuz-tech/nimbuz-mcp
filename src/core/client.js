// HTTP client for the Nimbuz API gateway. Ported from nimbuz-cli/src/core/http.js;
// keep the two in step until they move into a shared package.
import { ApiError, AuthError, ToolError } from "./errors.js";
import { redactText } from "./redact.js";
import { sleep } from "./util.js";

const DEFAULT_TIMEOUT = Number(process.env.NIMBUZ_TIMEOUT_MS) || 60_000;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const CONNECT_RETRIES = 3;
const CONNECT_ERRORS = new Set(["UND_ERR_CONNECT_TIMEOUT", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ETIMEDOUT"]);

export const API_KEY_PATTERN = /^nmz_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/;

/** nmz_<lookupId>_… — the lookup id is not secret and identifies the key in the portal. */
export function maskApiKey(key) {
  const match = /^(nmz_[0-9a-f]{12})_/.exec(String(key ?? ""));
  return match ? `${match[1]}_…` : key ? "***" : null;
}

/** The gateway expects Origin/Referer of the portal (app.<domain>) that matches the API URL. */
export function portalOrigin(apiUrl) {
  try {
    const url = new URL(apiUrl);
    if (url.hostname.startsWith("api.")) return `${url.protocol}//app.${url.hostname.slice(4)}`;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** Extracts a readable message from the many error shapes the services return. */
export function extractError(body, status) {
  const result = { message: undefined, code: undefined, details: [] };
  if (body == null) return result;
  if (typeof body === "string") {
    const text = body.trim();
    result.message = text.startsWith("<") ? undefined : text.slice(0, 500);
    return result;
  }
  const wrapped = body.response?.error || body.response;
  const err = typeof body.error === "object" && body.error ? body.error : wrapped?.error || wrapped;
  result.code = err?.code || err?.errorCode || body.data?.errorCode || body.code || body.errorCode;
  result.message =
    (typeof body.error === "string" && body.error) || err?.message || body.data?.errorMessage || body.errorMessage || body.message || body.customError;
  const details = err?.details || body.details || body.errors;
  if (Array.isArray(details)) {
    result.details = details.map((item) => (typeof item === "string" ? item : item?.message || item?.msg || JSON.stringify(item)));
  } else if (typeof details === "string") {
    result.details = [details];
  }
  if (result.message === "Validation Error" && result.details.length === 1) {
    result.message = result.details[0];
    result.details = [];
  }
  if (!result.message && status) result.message = `HTTP ${status}`;
  return result;
}

export function hintFor(status, code) {
  if (code === "API_KEY_NOT_ALLOWED") return "API keys cannot manage users, policies, 2FA or other API keys. Do this in the Nimbuz portal.";
  if (code === "API_KEY_ENDPOINT_NOT_ALLOWED") return "This API key's endpoint allow-list does not include this call. An account admin can widen it in the portal (API keys).";
  if (code === "API_KEY_RATE_LIMITED") return "Too many requests with this API key. Wait a minute and try again.";
  if (code === "API_KEY_VERIFY_UNAVAILABLE") return "Nimbuz could not check the API key right now. Try again shortly.";
  if (code === "ACCOUNT_INACTIVE" || code === "ACCOUNT_DEACTIVATED") return "The account this API key belongs to is not active. Contact Nimbuz support.";
  if (status === 401) return "The API key is missing, invalid, expired or revoked. Create one in the portal (API keys), then run `nimbuz login` or set NIMBUZ_API_KEY for this MCP server.";
  if (status === 403) return "This API key has no permission for this project/environment/action. An account admin can grant it in the portal (API keys → Permissions).";
  if (code === "DELETE_NOT_ALLOWED") return "Delete the project's environments first.";
  if (code === "ENV_DELETE_FAILED") return "Delete the environment's apps and tools first.";
  if (code === "TOOL_BUSY") return "A previous change is still rolling out. Try again shortly.";
  return undefined;
}

/** Unwraps the standard {status, message, data} envelope. */
export function unwrap(body) {
  if (body && typeof body === "object" && !Array.isArray(body) && "data" in body) return body.data;
  return body;
}

export class ApiClient {
  constructor({ baseUrl, apiKey, userAgent = "nimbuz-mcp", log } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.apiKey = apiKey;
    this.userAgent = userAgent;
    this.origin = portalOrigin(baseUrl);
    this.log = log ?? (() => {});
  }

  buildUrl(pathname, query) {
    const url = /^https?:\/\//i.test(pathname) ? new URL(pathname) : new URL(`${this.baseUrl}/${String(pathname).replace(/^\/+/, "")}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value)) value.forEach((item) => url.searchParams.append(key, String(item)));
      else url.searchParams.set(key, String(value));
    }
    return url;
  }

  headers({ auth = true, json = true, accept = "application/json, text/plain, */*" } = {}) {
    const headers = {
      Accept: accept,
      "User-Agent": this.userAgent,
      ...(json ? { "Content-Type": "application/json" } : {}),
      ...(this.origin ? { Origin: this.origin, Referer: `${this.origin}/` } : {})
    };
    if (auth) {
      if (!this.apiKey) throw new AuthError("No Nimbuz API key.");
      headers["X-API-Key"] = this.apiKey;
    }
    return headers;
  }

  /** Performs a request and returns the parsed JSON body (or text). Throws ApiError on non-2xx. */
  async request(method, pathname, { query, body, auth = true, timeout = DEFAULT_TIMEOUT, retries } = {}) {
    const url = this.buildUrl(pathname, query);
    const upper = method.toUpperCase();
    const maxRetries = retries ?? (upper === "GET" ? 2 : 0);
    const hasBody = body !== undefined;
    const init = { method: upper, headers: this.headers({ auth, json: hasBody }), body: hasBody ? JSON.stringify(body) : undefined };

    for (let attempt = 0; ; attempt += 1) {
      const started = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), timeout);
      let response;
      try {
        this.log(`→ ${upper} ${url}`);
        if (hasBody) this.log(`  body ${redactText(JSON.stringify(body))}`);
        response = await fetch(url, { ...init, signal: controller.signal });
      } catch (error) {
        clearTimeout(timer);
        // A failed connect never reached the server, so any method may be retried.
        const connectFailure = CONNECT_ERRORS.has(error?.cause?.code);
        if (attempt < maxRetries || (connectFailure && attempt < CONNECT_RETRIES)) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        const reason = error?.name === "AbortError" || error?.message === "timeout" ? `timed out after ${timeout / 1000}s` : error?.cause?.code || error?.message;
        throw new ToolError(`Could not reach ${url.host} (${reason}).`, { hint: "Check the network connection or VPN, then try again." });
      }
      clearTimeout(timer);

      const text = await response.text();
      this.log(`← ${response.status} ${Date.now() - started}ms`);
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
      }
      if (response.ok) return parsed;

      if (RETRYABLE_STATUS.has(response.status) && attempt < maxRetries) {
        await sleep(400 * 2 ** attempt);
        continue;
      }

      const { message, code, details } = extractError(parsed, response.status);
      const fallback = response.status === 404 ? `Not found: ${upper} ${url.pathname}` : `Request failed: ${upper} ${url.pathname}`;
      const generic = !message || /^HTTP \d+$/.test(message);
      throw new ApiError(generic ? fallback : message, {
        status: response.status,
        code,
        details,
        method: upper,
        url: url.toString(),
        hint: hintFor(response.status, code)
      });
    }
  }

  get(pathname, options) {
    return this.request("GET", pathname, options);
  }

  post(pathname, body, options = {}) {
    return this.request("POST", pathname, { ...options, body: body ?? {} });
  }

  put(pathname, body, options = {}) {
    return this.request("PUT", pathname, { ...options, body: body ?? {} });
  }

  patch(pathname, body, options = {}) {
    return this.request("PATCH", pathname, { ...options, body: body ?? {} });
  }

  /** DELETE; some services expect a JSON body (pass `body`). */
  delete(pathname, options = {}) {
    return this.request("DELETE", pathname, options);
  }

  /**
   * Opens a Server-Sent Events stream and returns the first event's data (parsed JSON
   * when possible), or null when nothing arrives within `timeoutMs`.
   */
  async streamFirst(pathname, { query, timeoutMs = 8000 } = {}) {
    const url = this.buildUrl(pathname, query);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    this.log(`→ SSE ${url}`);
    try {
      const response = await fetch(url, { headers: this.headers({ json: false, accept: "text/event-stream" }), signal: controller.signal });
      if (!response.ok) {
        const text = await response.text();
        let parsed = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          /* keep text */
        }
        const { message, code } = extractError(parsed, response.status);
        throw new ApiError(message, { status: response.status, code, hint: hintFor(response.status, code) });
      }
      const decoder = new TextDecoder();
      let buffer = "";
      let data = [];
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.search(/\r?\n/)) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + (buffer[index] === "\r" ? 2 : 1));
          if (line === "") {
            if (data.length) {
              const raw = data.join("\n");
              try {
                return JSON.parse(raw);
              } catch {
                return raw;
              }
            }
            data = [];
          } else if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
          }
        }
      }
      return null;
    } catch (error) {
      if (controller.signal.aborted) return null;
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
}
