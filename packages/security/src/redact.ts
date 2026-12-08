// Adapted from OpenMausBot server/secret-vault.ts and server/vault-store.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
export const REDACTED = "[redacted]";

const MIN_SECRET = 4;
const SECRET_KEY = /pass(word|phrase)?|secret|token(?!s)|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

const htmlEscaped = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The ways a secret value shows up in tool output: as is, JSON-escaped, HTML-escaped, URL- and form-encoded. */
export function secretForms(value: string): string[] {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1), htmlEscaped(value)]);
  try {
    forms.add(encodeURIComponent(value));
    forms.add(encodeURIComponent(value).replace(/%20/g, "+"));
    forms.add(new URLSearchParams([["", value]]).toString().slice(1));
  } catch {
    // lone surrogates cannot be URL-encoded; the literal forms above still apply
  }
  return [...forms].filter((form) => form.length >= MIN_SECRET);
}

/**
 * Masks every occurrence of the given secret values (and their encoded forms) in strings anywhere inside `value`.
 * Security: tool output and errors pass through this before they reach the model, events or the audit log,
 * so a tool that echoes an injected credential does not leak it.
 */
export function redactValues<T>(value: T, secrets: readonly string[]): T {
  const forms = [...new Set(secrets.filter((s) => typeof s === "string").flatMap(secretForms))].sort((a, b) => b.length - a.length);
  if (forms.length === 0) return value;
  const pattern = new RegExp(forms.map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const visit = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.replace(pattern, REDACTED);
    if (v === null || typeof v !== "object" || depth > 50) return v;
    if (Array.isArray(v)) return v.map((x) => visit(x, depth + 1));
    if (v instanceof Date) return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x, depth + 1)]));
  };
  return visit(value, 0) as T;
}

/**
 * Replaces values under secret-looking keys (password, token, apiKey, cookies, …), whatever their shape.
 * Counters such as `tokens` / `inputTokens` are not secrets and stay readable. Defence in depth for audit data.
 */
export function redactSecretKeys<T>(value: T): T {
  const visit = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== "object" || depth > 50) return v;
    if (Array.isArray(v)) return v.map((x) => visit(x, depth + 1));
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && x !== null && x !== undefined && typeof x !== "boolean" ? REDACTED : visit(x, depth + 1)]),
    );
  };
  return visit(value, 0) as T;
}
