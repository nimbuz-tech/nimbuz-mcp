/** An error whose message (and hint) is shown to the model as a tool error. */
export class ToolError extends Error {
  constructor(message, { hint, code, details } = {}) {
    super(message);
    this.name = "ToolError";
    this.hint = hint;
    this.code = code;
    this.details = details;
  }
}

/** No API key, or the gateway rejected it. */
export class AuthError extends ToolError {
  constructor(message, { hint } = {}) {
    super(message, { hint: hint ?? "Create an API key in the Nimbuz portal (API keys), then run `nimbuz login` in a terminal or set NIMBUZ_API_KEY for this MCP server.", code: "AUTH_REQUIRED" });
    this.name = "AuthError";
  }
}

/** A name or ID did not match anything. */
export class NotFoundError extends ToolError {
  constructor(message, { hint } = {}) {
    super(message, { hint, code: "NOT_FOUND" });
    this.name = "NotFoundError";
  }
}

/** A non-2xx API response. */
export class ApiError extends ToolError {
  constructor(message, { status, code, details, method, url, hint } = {}) {
    super(message, { hint, code, details });
    this.name = "ApiError";
    this.status = status;
    this.method = method;
    this.url = url;
  }
}

/** Renders any error as the text the model sees. */
export function errorText(error) {
  const lines = [error?.message || String(error)];
  if (error?.details?.length) lines.push(...error.details.map((detail) => `- ${detail}`));
  if (error?.code && !lines[0].includes(error.code)) lines.push(`Code: ${error.code}`);
  if (error?.status) lines.push(`HTTP status: ${error.status}`);
  if (error?.hint) lines.push(`Hint: ${error.hint}`);
  return lines.join("\n");
}
