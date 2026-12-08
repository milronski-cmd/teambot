import { nowIso, type EventBus, type Login, type Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";

/** A config value kept out of the config: the config holds "vault:<key>", the value lives in the SecretStore. */
export const POINTER_PREFIX = "vault:";
export const pointer = (key: string): string => `${POINTER_PREFIX}${key}`;

const SECRET_NAME = /(?:auth|token|secret|passw|api[-_]?key|apikey|access[-_]?key|private[-_]?key|credential|cookie|session|bearer|signature|(?:^|[-_])key$)/i;
const SECRET_VALUE = /^(?:bearer\s+\S|basic\s+\S|sk-|sk_|pk_live|rk_live|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abpr]-|AKIA|AIza|ya29\.|ntn_|secret_|lin_api_)/i;

export function isSecretEntry(name: string, value: string): boolean {
  if (!value || value.startsWith(POINTER_PREFIX)) return false;
  return SECRET_NAME.test(name) || SECRET_VALUE.test(value.trim());
}

/** Per-server secret values: "env.<NAME>", "header.<Name>", "oauth.clientSecret" and the OAuth state ("oauth.*"). */
export interface SecretStore {
  readonly kind: "vault" | "db";
  get(serverId: string): Promise<Record<string, string>>;
  /** Sets the given keys; an undefined value deletes the key. Calls for one server never interleave. */
  patch(serverId: string, changes: Record<string, string | undefined>): Promise<Record<string, string>>;
  remove(serverId: string): Promise<void>;
  /** Resolves true when the status changed (always true without a Vault, which keeps no status). */
  setLoginStatus(serverId: string, status: Login["status"]): Promise<boolean>;
}

class Locks {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return next;
  }
}

export const loginIdFor = (serverId: string): string => `mcp_${serverId}`;

/** Secrets in the Vault: one login per MCP server, so the dashboard's vault view lists them and nothing is in plain text. */
export function vaultSecretStore(vault: Vault, label: (serverId: string) => string, events?: EventBus): SecretStore {
  const locks = new Locks();
  const ensureLogin = (serverId: string, change: Partial<Pick<Login, "status" | "kind">> = {}): Login => {
    const id = loginIdFor(serverId);
    const existing = vault.logins().find((l) => l.id === id);
    if (existing && (change.status ?? existing.status) === existing.status && (change.kind ?? existing.kind) === existing.kind) return existing;
    const login: Login = existing
      ? { ...existing, ...change, lastCheckedAt: nowIso() }
      : { id, label: label(serverId), service: `mcp:${serverId}`, kind: change.kind ?? "api-key", sites: [], allowedAgentIds: [], concurrency: "parallel", status: change.status ?? "ok", createdAt: nowIso() };
    return vault.upsertLogin(login);
  };
  return {
    kind: "vault",
    async get(serverId) {
      return (await vault.getSecret(loginIdFor(serverId))) ?? {};
    },
    patch(serverId, changes) {
      return locks.run(serverId, async () => {
        const current = (await vault.getSecret(loginIdFor(serverId))) ?? {};
        const next = applyChanges(current, changes);
        ensureLogin(serverId);
        await vault.setSecret(loginIdFor(serverId), next);
        return next;
      });
    },
    remove(serverId) {
      return locks.run(serverId, async () => {
        if (vault.logins().some((l) => l.id === loginIdFor(serverId))) await vault.removeLogin(loginIdFor(serverId));
      });
    },
    async setLoginStatus(serverId, status) {
      const before = vault.logins().find((l) => l.id === loginIdFor(serverId))?.status;
      const login = ensureLogin(serverId, { status, kind: "oauth" });
      if (before === status) return false;
      events?.publish({ type: "login.status", data: { loginId: login.id, status } });
      return true;
    },
  };
}

/** Fallback without a Vault: secrets in their own column, still never returned by servers(). */
export function dbSecretStore(db: Db): SecretStore {
  const locks = new Locks();
  const read = (serverId: string): Record<string, string> => {
    const row = db.get<{ secrets_json: string | null }>("SELECT secrets_json FROM mcp_servers WHERE id = ?", [serverId]);
    if (!row?.secrets_json) return {};
    try {
      return JSON.parse(row.secrets_json) as Record<string, string>;
    } catch {
      return {};
    }
  };
  return {
    kind: "db",
    async get(serverId) {
      return read(serverId);
    },
    patch(serverId, changes) {
      return locks.run(serverId, async () => {
        const next = applyChanges(read(serverId), changes);
        db.run("UPDATE mcp_servers SET secrets_json = ? WHERE id = ?", [JSON.stringify(next), serverId]);
        return next;
      });
    },
    remove(serverId) {
      return locks.run(serverId, async () => {
        db.run("UPDATE mcp_servers SET secrets_json = NULL WHERE id = ?", [serverId]);
      });
    },
    async setLoginStatus() {
      return true;
    },
  };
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

/** "${NAME}" and "${NAME:-default}" in an imported config resolve against the engine's environment at connect time. */
export function expandEnvRefs(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def: string | undefined) => env[name] ?? def ?? "");
}
