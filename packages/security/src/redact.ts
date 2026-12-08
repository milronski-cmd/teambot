// Adapted from OpenMausBot server/secret-vault.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
export const REDACTED = "[redacted]";

const SECRET_KEY = /pass(word|phrase)?|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

/**
 * Masks every occurrence of the given secret values in strings anywhere inside `value`.
 * Security: tool output and errors pass through this before they reach the model, events or the audit log,
 * so a tool that echoes an injected credential does not leak it.
 */
export function redactValues<T>(value: T, secrets: readonly string[]): T {
  const forms = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 4))].sort((a, b) => b.length - a.length);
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

/** Replaces values under secret-looking keys (password, token, apiKey, …). Defence in depth for audit data. */
export function redactSecretKeys<T>(value: T): T {
  const visit = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v !== "object" || depth > 50) return v;
    if (Array.isArray(v)) return v.map((x) => visit(x, depth + 1));
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) && (typeof x === "string" || typeof x === "number") ? REDACTED : visit(x, depth + 1)]),
    );
  };
  return visit(value, 0) as T;
}
