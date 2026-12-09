import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  Login,
  PROVIDER_KEY_FIELD,
  ServiceError,
  actor,
  providerLoginId,
  systemClock,
  type AuditLog,
  type Clock,
  type EventBus,
  type Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { canonicalJson } from "./canonical.ts";
import { createKeyFile, defaultProtector, readKeyFile, type KeyProtector } from "./key-protector.ts";

export interface VaultDeps {
  db: Db;
  /** Folder for the protected master key file (the composition root passes `<home>/vault`). */
  dir: string;
  /** Default: DPAPI on Windows, a 0600 key file elsewhere. */
  protector?: KeyProtector;
  events?: EventBus;
  audit?: AuditLog;
  now?: Clock;
}

/** `by` on the write methods is the actor for the audit log (default actor.system("security")). */
export interface SecurityVault extends Vault {
  upsertLogin(l: Login, by?: string): Login;
  setSecret(loginId: string, secret: Record<string, string>, by?: string): Promise<void>;
  removeLogin(id: string, by?: string): Promise<void>;
  getLogin(id: string): Login | undefined;
  /** Whether secret material is stored for the login (never the material itself). */
  hasSecret(loginId: string): boolean;
  /** Which protector guards the master key on this machine. */
  keyKind(): KeyProtector["kind"];
  /** Provider API key: login providerLoginId(id), kind "api-key", service "provider:<id>", secret { apiKey }. */
  setProviderKey(providerId: string, apiKey: string, by?: string): Promise<Login>;
  hasProviderKey(providerId: string): boolean;
  /** Creates the master key now if there is none (the composition root calls it once at start). */
  ensureKey(): Promise<void>;
}

const MIGRATIONS = [
  `CREATE TABLE security_logins (id TEXT PRIMARY KEY, service TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE security_secrets (login_id TEXT PRIMARY KEY, nonce TEXT NOT NULL, tag TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);`,
];

const KEY_FILE = "master.key";
const aad = (loginId: string): Buffer => Buffer.from(`teambot-vault:v1:${loginId}`, "utf8");
const SYSTEM = actor.system("security");

const invalid = (message: string): ServiceError => new ServiceError("invalid-secret", 400, message);

/** The two secret layouts the contracts fix (Login doc): provider keys and browser sessions. Others are free-form. */
function checkLayout(login: Login, secret: Record<string, string>): void {
  if (login.id.startsWith(providerLoginId(""))) {
    if (!secret[PROVIDER_KEY_FIELD]?.trim()) throw invalid(`provider login ${login.id} needs a non-empty "${PROVIDER_KEY_FIELD}"`);
  }
  if (login.kind === "browser-session") {
    let state: unknown;
    try {
      state = JSON.parse(secret.storageState ?? "");
    } catch {
      state = undefined;
    }
    if (state === null || typeof state !== "object" || Array.isArray(state)) throw invalid(`browser-session login ${login.id} needs "storageState" as a JSON object`);
  }
}

/**
 * Login vault. Login records live in the DB; secret material is AES-256-GCM encrypted per login (the login id is
 * bound in as associated data, so ciphertexts cannot be swapped between logins). The master key is wrapped by
 * DPAPI on Windows (or a 0600 key file elsewhere) and is never written in plain text to a config file.
 */
export function createVault(deps: VaultDeps): SecurityVault {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  const protector = deps.protector ?? defaultProtector();
  const keyPath = join(deps.dir, KEY_FILE);
  db.migrate("security.vault", MIGRATIONS);
  let keyPromise: Promise<Buffer> | undefined;

  const unwrap = async (): Promise<Buffer | undefined> => {
    const file = readKeyFile(keyPath);
    if (!file) return undefined;
    if (file.kind !== protector.kind) throw new Error(`vault key is protected with ${file.kind}, but this vault uses ${protector.kind}`);
    const key = await protector.unprotect(file.blob);
    if (key.length !== 32) throw new Error("vault key has the wrong length");
    return key;
  };

  /** A key file written by a racing process may still be mid-write when the fallback path (no hard links) is used. */
  const unwrapWinner = async (): Promise<Buffer> => {
    for (let attempt = 0; ; attempt++) {
      try {
        const key = await unwrap();
        if (key) return key;
      } catch (err) {
        if (attempt >= 20) throw err;
      }
      if (attempt >= 20) throw new Error(`vault key file ${keyPath} disappeared while it was being created`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const loadKey = async (): Promise<Buffer> => {
    const existing = await unwrap();
    if (existing) return existing;
    const stored = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM security_secrets")?.n ?? 0;
    if (stored > 0) throw new Error(`vault key file ${keyPath} is missing while encrypted secrets exist; refusing to create a new key`);
    const key = randomBytes(32);
    const created = createKeyFile(keyPath, { v: 1, kind: protector.kind, blob: await protector.protect(key), createdAt: now().toISOString() });
    return created ? key : unwrapWinner();
  };

  const key = (): Promise<Buffer> => {
    keyPromise ??= loadKey().catch((err: unknown) => {
      keyPromise = undefined;
      throw err;
    });
    return keyPromise;
  };

  const getLogin = (id: string): Login | undefined => {
    const row = db.get<{ json: string }>("SELECT json FROM security_logins WHERE id = ?", [id]);
    return row ? Login.parse(JSON.parse(row.json)) : undefined;
  };

  const audit = (by: string, action: string, subject: string, data: Record<string, unknown>): void => {
    try {
      deps.audit?.append(by, action, subject, data);
    } catch (err) {
      console.error("[security] audit append failed", err);
    }
  };

  const upsertLogin = (input: Login, by = SYSTEM): Login => {
    const parsed = Login.safeParse(input);
    if (!parsed.success) throw new ServiceError("invalid-login", 400, parsed.error.issues.map((i) => `${i.path.join(".") || "login"}: ${i.message}`).join("; "));
    const l = parsed.data;
    const prev = getLogin(l.id);
    db.run(
      "INSERT INTO security_logins (id, service, json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET service = excluded.service, json = excluded.json, updated_at = excluded.updated_at",
      [l.id, l.service, JSON.stringify(l), now().toISOString()],
    );
    const sameApartFromCheck = prev !== undefined && canonicalJson({ ...prev, lastCheckedAt: undefined }) === canonicalJson({ ...l, lastCheckedAt: undefined });
    if (!sameApartFromCheck) {
      audit(by, prev ? "login.updated" : "login.created", l.id, { service: l.service, kind: l.kind, status: l.status, allowedAgentIds: l.allowedAgentIds });
    }
    if (!prev || prev.status !== l.status) {
      try {
        deps.events?.publish({ type: "login.status", data: { loginId: l.id, status: l.status } });
      } catch (err) {
        console.error("[security] login.status publish failed", err);
      }
    }
    return l;
  };

  const setSecret = async (loginId: string, secret: Record<string, string>, by = SYSTEM): Promise<void> => {
    const login = getLogin(loginId);
    if (!login) throw new ServiceError("not-found", 404, `login ${loginId} not found`);
    if (secret === null || typeof secret !== "object" || Array.isArray(secret)) throw invalid("a secret is an object of string fields");
    for (const [k, v] of Object.entries(secret)) if (typeof v !== "string") throw invalid(`secret field ${k} must be a string`);
    checkLayout(login, secret);
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", await key(), nonce);
    cipher.setAAD(aad(loginId));
    const body = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
    db.run(
      "INSERT INTO security_secrets (login_id, nonce, tag, body, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(login_id) DO UPDATE SET nonce = excluded.nonce, tag = excluded.tag, body = excluded.body, updated_at = excluded.updated_at",
      [loginId, nonce.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64"), now().toISOString()],
    );
    audit(by, "vault.secret.set", loginId, { fields: Object.keys(secret).sort() });
  };

  const hasSecret = (loginId: string): boolean => db.get("SELECT 1 AS x FROM security_secrets WHERE login_id = ?", [loginId]) !== undefined;

  return {
    logins() {
      return db.all<{ json: string }>("SELECT json FROM security_logins ORDER BY id").map((r) => Login.parse(JSON.parse(r.json)));
    },

    upsertLogin,
    setSecret,

    async getSecret(loginId) {
      const row = db.get<{ nonce: string; tag: string; body: string }>("SELECT nonce, tag, body FROM security_secrets WHERE login_id = ?", [loginId]);
      if (!row) return undefined;
      const decipher = createDecipheriv("aes-256-gcm", await key(), Buffer.from(row.nonce, "base64"));
      decipher.setAAD(aad(loginId));
      decipher.setAuthTag(Buffer.from(row.tag, "base64"));
      let text: string;
      try {
        text = Buffer.concat([decipher.update(Buffer.from(row.body, "base64")), decipher.final()]).toString("utf8");
      } catch {
        throw new Error(`vault entry for ${loginId} cannot be decrypted (wrong key or tampered)`);
      }
      return JSON.parse(text) as Record<string, string>;
    },

    async removeLogin(id, by = SYSTEM) {
      const existed = db.tx(() => {
        db.run("DELETE FROM security_secrets WHERE login_id = ?", [id]);
        return db.run("DELETE FROM security_logins WHERE id = ?", [id]).changes > 0;
      });
      if (existed) audit(by, "login.removed", id, {});
    },

    getLogin,
    hasSecret,
    keyKind() {
      return protector.kind;
    },

    async setProviderKey(providerId, apiKey, by = SYSTEM) {
      if (typeof apiKey !== "string" || !apiKey.trim()) throw invalid(`provider ${providerId} needs a non-empty API key`);
      const id = providerLoginId(providerId);
      const prev = getLogin(id);
      const login = upsertLogin(
        prev
          ? { ...prev, kind: "api-key", service: `provider:${providerId}`, status: "ok" }
          : Login.parse({ id, label: providerId, service: `provider:${providerId}`, kind: "api-key", status: "ok", createdAt: now().toISOString() }),
        by,
      );
      await setSecret(id, { [PROVIDER_KEY_FIELD]: apiKey.trim() }, by);
      return login;
    },

    hasProviderKey(providerId) {
      return hasSecret(providerLoginId(providerId));
    },

    async ensureKey() {
      await key();
    },
  };
}
