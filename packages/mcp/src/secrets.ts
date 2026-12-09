import { nowIso, type Clock, type Login, type Vault } from "@teambot/contracts";

/** One vault login per MCP server holds its secrets (config fields and the OAuth state). */
export const loginIdFor = (serverId: string): string => `mcp_${serverId}`;

/** Whole-value pointer kept in the config instead of a secret: "vault:<loginId>#<field>" (see McpServerConfig). */
export const pointer = (loginId: string, field: string): string => `vault:${loginId}#${field}`;
/** The same reference inside a longer string (stdio args, URL query): "${vault:<loginId>#<field>}". */
export const inlineRef = (loginId: string, field: string): string => `\${vault:${loginId}#${field}}`;

const POINTER = /^vault:([^#\s]+)#(\S+)$/;
/** ${vault:<login>#<field>} or ${NAME} / ${NAME:-default}. */
const PLACEHOLDER = /\$\{(?:vault:([^#}\s]+)#([^}\s]+)|([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?)\}/g;

export function parsePointer(value: string): { loginId: string; field: string } | undefined {
  const m = POINTER.exec(value);
  return m ? { loginId: m[1]!, field: m[2]! } : undefined;
}

/** Every vault reference in a string: a whole-value pointer or inline ${vault:...} placeholders. */
export function vaultRefs(value: string): { loginId: string; field: string }[] {
  const whole = parsePointer(value);
  if (whole) return [whole];
  const out: { loginId: string; field: string }[] = [];
  for (const m of value.matchAll(PLACEHOLDER)) if (m[1] && m[2]) out.push({ loginId: m[1], field: m[2] });
  return out;
}

export const hasPlaceholder = (value: string): boolean => value.includes("${");

/** Config fields a config value may reference. The OAuth state (tokens, client, verifier) is never one of them. */
export function isConfigField(field: string): boolean {
  return field === "oauth.clientSecret" || /^(?:env|header|arg|query)\.[A-Za-z0-9._-]+$/.test(field);
}

const SECRET_NAME = /(?:auth|token|secret|passw|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|cookie|session|bearer|signature|(?:^|[-_])key$)/i;
const SECRET_VALUE = /^(?:bearer\s+\S|basic\s+\S|sk-|sk_|pk_live|rk_live|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abpr]-|AKIA|AIza|ya29\.|ntn_|secret_|lin_api_)/i;

export const looksSecretName = (name: string): boolean => SECRET_NAME.test(name);
export const looksSecretValue = (value: string): boolean => SECRET_VALUE.test(value.trim());

/** A literal value that belongs in the vault: secret by its name or by its shape. References are not secrets. */
export function isSecretEntry(name: string, value: string): boolean {
  if (!value || parsePointer(value) || hasPlaceholder(value)) return false;
  return looksSecretName(name) || looksSecretValue(value);
}

/**
 * The only environment variables "${NAME}" expands to: locations and system settings a launcher needs. Everything
 * else (the engine's provider keys, tokens) is never read into a server's definition; secrets go through the vault.
 */
export const ENV_ALLOW_LIST: ReadonlySet<string> = new Set([
  "PATH", "PATHEXT", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "PROGRAMFILES", "COMMONPROGRAMFILES", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "USERNAME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "OS", "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
]);

export interface Expansion {
  env: NodeJS.ProcessEnv;
  /** Secret of a reference, or undefined when it may not be used or does not exist. */
  secret: (loginId: string, field: string) => string | undefined;
  /** Secrets that were swapped in (to mask them in diagnostics). */
  used: string[];
  /** Placeholders that stayed empty: "${NAME}" not on the allow-list, or an unusable vault reference. */
  unresolved: Set<string>;
}

/** Expands placeholders in one config string; encode is applied to every substituted value (URL context). */
export function expand(value: string, x: Expansion, encode: (s: string) => string = (s) => s): string {
  return value.replace(PLACEHOLDER, (whole, loginId: string | undefined, field: string | undefined, name: string | undefined, def: string | undefined) => {
    if (loginId && field) {
      const secret = x.secret(loginId, field);
      if (secret === undefined) {
        x.unresolved.add(whole);
        return "";
      }
      if (secret) x.used.push(secret);
      return encode(secret);
    }
    const found = name && ENV_ALLOW_LIST.has(name.toUpperCase()) ? x.env[name] : undefined;
    if (found === undefined && def === undefined) x.unresolved.add(whole);
    return encode(found ?? def ?? "");
  });
}

export class Locks {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }
}

/**
 * Per-server secrets in the Vault: config fields ("env.<NAME>", "header.<Name>", "arg.<name>", "query.<name>",
 * "oauth.clientSecret") and the OAuth state ("oauth.tokens", ...). Writes for one server never interleave.
 */
export class ServerSecrets {
  private vault: Vault;
  private label: (serverId: string) => string;
  private now: Clock;
  private locks = new Locks();

  constructor(vault: Vault, label: (serverId: string) => string, now: Clock) {
    this.vault = vault;
    this.label = label;
    this.now = now;
  }

  async get(serverId: string): Promise<Record<string, string>> {
    return (await this.vault.getSecret(loginIdFor(serverId))) ?? {};
  }

  /** Sets the given keys; an undefined value deletes the key. A login created for a write that fails is removed again. */
  patch(serverId: string, changes: Record<string, string | undefined>): Promise<Record<string, string>> {
    return this.locks.run(serverId, async () => {
      const id = loginIdFor(serverId);
      const current = (await this.vault.getSecret(id)) ?? {};
      const next = applyChanges(current, changes);
      const existed = this.vault.logins().some((l) => l.id === id);
      if (!existed && Object.keys(next).length === 0) return next;
      if (!existed) this.ensureLogin(serverId);
      try {
        await this.vault.setSecret(id, next);
      } catch (err) {
        if (!existed) await this.vault.removeLogin(id).catch(() => {});
        throw err;
      }
      return next;
    });
  }

  remove(serverId: string): Promise<void> {
    return this.locks.run(serverId, async () => {
      const id = loginIdFor(serverId);
      if (this.vault.logins().some((l) => l.id === id)) await this.vault.removeLogin(id);
    });
  }

  /** Records the sign-in state on the server's login; resolves true when it changed. */
  async setLoginStatus(serverId: string, status: Login["status"]): Promise<boolean> {
    const before = this.vault.logins().find((l) => l.id === loginIdFor(serverId));
    if (before?.status === status && before.kind === "oauth") return false;
    this.ensureLogin(serverId, { status, kind: "oauth" });
    return before?.status !== status;
  }

  private ensureLogin(serverId: string, change: Partial<Pick<Login, "status" | "kind">> = {}): Login {
    const id = loginIdFor(serverId);
    const existing = this.vault.logins().find((l) => l.id === id);
    if (existing && (change.status ?? existing.status) === existing.status && (change.kind ?? existing.kind) === existing.kind) return existing;
    const at = nowIso(this.now);
    const login: Login = existing
      ? { ...existing, ...change, lastCheckedAt: at }
      : { id, label: this.label(serverId), service: `mcp:${serverId}`, kind: change.kind ?? "api-key", sites: [], allowedAgentIds: [], concurrency: "parallel", status: change.status ?? "ok", createdAt: at };
    return this.vault.upsertLogin(login);
  }
}

function applyChanges(current: Record<string, string>, changes: Record<string, string | undefined>): Record<string, string> {
  const next = { ...current };
  for (const [k, v] of Object.entries(changes)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next;
}

/** Replaces every known secret value in text (e.g. a server's stderr) with "***". */
export function maskSecrets(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const s of secrets) {
    if (s.length >= 6) out = out.split(s).join("***");
  }
  return out;
}
