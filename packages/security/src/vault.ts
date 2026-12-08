import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { Login, nowIso, type AuditLog, type EventBus, type Vault } from "@teambot/contracts";
import { paths, type Db } from "@teambot/store";
import { canonicalJson } from "./canonical.ts";
import { defaultProtector, readKeyFile, writeKeyFile, type KeyProtector } from "./key-protector.ts";

export interface VaultDeps {
  db: Db;
  /** Folder for the protected master key file (default `<TEAMBOT_HOME>/vault`). */
  dir?: string;
  /** Default: DPAPI on Windows, a 0600 key file elsewhere. */
  protector?: KeyProtector;
  events?: EventBus;
  audit?: AuditLog;
}

export interface SecurityVault extends Vault {
  getLogin(id: string): Login | undefined;
  /** Whether secret material is stored for the login (never the material itself). */
  hasSecret(loginId: string): boolean;
  /** Which protector guards the master key on this machine. */
  keyKind(): KeyProtector["kind"];
}

const MIGRATIONS = [
  `CREATE TABLE security_logins (id TEXT PRIMARY KEY, service TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE security_secrets (login_id TEXT PRIMARY KEY, nonce TEXT NOT NULL, tag TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);`,
];

const KEY_FILE = "master.key";
const aad = (loginId: string): Buffer => Buffer.from(`teambot-vault:v1:${loginId}`, "utf8");

/**
 * Login vault. Login records live in the DB; secret material is AES-256-GCM encrypted per login (the login id is
 * bound in as associated data, so ciphertexts cannot be swapped between logins). The master key is wrapped by
 * DPAPI on Windows (or a 0600 key file elsewhere) and is never written in plain text to a config file.
 */
export function createVault(deps: VaultDeps): SecurityVault {
  const { db } = deps;
  const protector = deps.protector ?? defaultProtector();
  const keyPath = join(deps.dir ?? paths.vault(), KEY_FILE);
  db.migrate("security.vault", MIGRATIONS);
  let keyPromise: Promise<Buffer> | undefined;

  const loadKey = async (create: boolean): Promise<Buffer | undefined> => {
    const file = readKeyFile(keyPath);
    if (file) {
      if (file.kind !== protector.kind) throw new Error(`vault key is protected with ${file.kind}, but this vault uses ${protector.kind}`);
      const key = await protector.unprotect(file.blob);
      if (key.length !== 32) throw new Error("vault key has the wrong length");
      return key;
    }
    const stored = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM security_secrets")?.n ?? 0;
    if (stored > 0) throw new Error(`vault key file ${keyPath} is missing while encrypted secrets exist; refusing to create a new key`);
    if (!create) return undefined;
    const key = randomBytes(32);
    writeKeyFile(keyPath, { v: 1, kind: protector.kind, blob: await protector.protect(key), createdAt: nowIso() });
    return key;
  };

  const key = (): Promise<Buffer> => {
    keyPromise ??= loadKey(true).then((k) => k!).catch((err: unknown) => {
      keyPromise = undefined;
      throw err;
    });
    return keyPromise;
  };

  const getLogin = (id: string): Login | undefined => {
    const row = db.get<{ json: string }>("SELECT json FROM security_logins WHERE id = ?", [id]);
    return row ? Login.parse(JSON.parse(row.json)) : undefined;
  };

  return {
    logins() {
      return db.all<{ json: string }>("SELECT json FROM security_logins ORDER BY id").map((r) => Login.parse(JSON.parse(r.json)));
    },

    upsertLogin(input) {
      const l = Login.parse(input);
      const prev = getLogin(l.id);
      db.run(
        "INSERT INTO security_logins (id, service, json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET service = excluded.service, json = excluded.json, updated_at = excluded.updated_at",
        [l.id, l.service, JSON.stringify(l), nowIso()],
      );
      const sameApartFromCheck = prev !== undefined && canonicalJson({ ...prev, lastCheckedAt: undefined }) === canonicalJson({ ...l, lastCheckedAt: undefined });
      if (!sameApartFromCheck) {
        deps.audit?.append("system", prev ? "login.updated" : "login.created", l.id, {
          service: l.service, kind: l.kind, status: l.status, allowedAgentIds: l.allowedAgentIds,
        });
      }
      if (!prev || prev.status !== l.status) deps.events?.publish({ type: "login.status", data: { loginId: l.id, status: l.status } });
      return l;
    },

    async setSecret(loginId, secret) {
      if (!getLogin(loginId)) throw new Error(`login ${loginId} not found`);
      for (const [k, v] of Object.entries(secret)) if (typeof v !== "string") throw new TypeError(`secret field ${k} must be a string`);
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", await key(), nonce);
      cipher.setAAD(aad(loginId));
      const body = Buffer.concat([cipher.update(JSON.stringify(secret), "utf8"), cipher.final()]);
      db.run(
        "INSERT INTO security_secrets (login_id, nonce, tag, body, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(login_id) DO UPDATE SET nonce = excluded.nonce, tag = excluded.tag, body = excluded.body, updated_at = excluded.updated_at",
        [loginId, nonce.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64"), nowIso()],
      );
      deps.audit?.append("system", "vault.secret.set", loginId, { fields: Object.keys(secret).sort() });
    },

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

    async removeLogin(id) {
      const existed = db.tx(() => {
        db.run("DELETE FROM security_secrets WHERE login_id = ?", [id]);
        return db.run("DELETE FROM security_logins WHERE id = ?", [id]).changes > 0;
      });
      if (existed) deps.audit?.append("system", "login.removed", id, {});
    },

    getLogin,
    hasSecret(loginId) {
      return db.get("SELECT 1 AS x FROM security_secrets WHERE login_id = ?", [loginId]) !== undefined;
    },
    keyKind() {
      return protector.kind;
    },
  };
}
