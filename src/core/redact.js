// Masks secrets before anything reaches the model (or a debug log).

export const MASK = "***";

const SENSITIVE_KEY = /pass(word)?|secret|token|api[_-]?key|apikey|credential|private[_-]?key|access[_-]?key/i;
// Maps whose values are always secret, whatever their keys are.
const SECRET_MAPS = new Set(["secret", "secrets"]);

export function isSensitiveKey(key) {
  return SENSITIVE_KEY.test(String(key));
}

/** Returns a deep copy with secret values replaced by "***". */
export function redact(value, parentKey) {
  if (Array.isArray(value)) return value.map((item) => redact(item, parentKey));
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_MAPS.has(key) && item && typeof item === "object" && !Array.isArray(item)) {
      result[key] = Object.fromEntries(Object.keys(item).map((name) => [name, MASK]));
    } else if (isSensitiveKey(key) && item !== null && item !== undefined && typeof item !== "object" && typeof item !== "boolean") {
      result[key] = item === "" ? "" : MASK;
    } else if (key === "value" && isSensitiveKey(parentKey) && item !== null && typeof item !== "object") {
      // schema style: { "auth.password": { value: "…" } }
      result[key] = MASK;
    } else {
      result[key] = redact(item, key);
    }
  }
  return result;
}

/** Masks secrets inside a JSON string (for debug logs). */
export function redactText(text) {
  let out = String(text).replace(/("[^"]*(?:pass(?:word)?|secret|token|api[_-]?key|credential|private[_-]?key)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, `$1"${MASK}"`);
  out = out.replace(/("secret"\s*:\s*\{)([^}]*)\}/g, (_, head, body) => `${head}${body.replace(/(:\s*)"(?:[^"\\]|\\.)*"/g, `$1"${MASK}"`)}}`);
  return out;
}
