import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PROVIDER_KEY_FIELD, ServiceError, errorStatus, nowIso, providerLoginId } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createAuditLog, createKeyFile, createVault, dpapiProtector, fileProtector, readKeyFile } from "../src/index.ts";
import { makeBus, tempDir } from "./helpers.ts";

const login = (id = "lgn_gsc") => ({ id, label: "Search Console", service: "google-search-console", kind: "oauth" as const, status: "ok" as const, sites: [], allowedAgentIds: [], concurrency: "parallel" as const, createdAt: nowIso() });
const SECRET = { refreshToken: "1//super-secret-refresh-token", clientSecret: "GOCSPX-very-secret" };

function scanForPlaintext(dir: string, db: Db, needles: string[]): string[] {
  const hits: string[] = [];
  for (const f of readdirSync(dir)) {
    const text = readFileSync(join(dir, f), "utf8");
    for (const n of needles) if (text.includes(n)) hits.push(`${f}:${n}`);
  }
  const rows = JSON.stringify(db.all("SELECT * FROM security_secrets")) + JSON.stringify(db.all("SELECT * FROM security_logins"));
  for (const n of needles) if (rows.includes(n)) hits.push(`db:${n}`);
  return hits;
}

describe("vault (file protector)", () => {
  it("stores login records and encrypted secrets, never plaintext", async () => {
    const dir = tempDir();
    try {
      const { db, bus, seen } = makeBus();
      const audit = createAuditLog({ db });
      const vault = createVault({ db, dir, protector: fileProtector(), events: bus, audit });
      vault.upsertLogin(login());
      await vault.setSecret("lgn_gsc", SECRET);
      expect(await vault.getSecret("lgn_gsc")).toEqual(SECRET);
      expect(vault.logins().map((l) => l.id)).toEqual(["lgn_gsc"]);
      expect(vault.hasSecret("lgn_gsc")).toBe(true);
      expect(scanForPlaintext(dir, db, Object.values(SECRET))).toEqual([]);
      expect(JSON.stringify(audit.list())).not.toContain("super-secret");
      expect(audit.list().find((e) => e.action === "vault.secret.set")?.data).toEqual({ fields: ["clientSecret", "refreshToken"] });
      expect(seen.filter((e) => e.type === "login.status")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reopens with the same key file and returns undefined for unknown logins", async () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const v1 = createVault({ db, dir, protector: fileProtector() });
      v1.upsertLogin(login());
      await v1.setSecret("lgn_gsc", SECRET);
      const v2 = createVault({ db, dir, protector: fileProtector() });
      expect(await v2.getSecret("lgn_gsc")).toEqual(SECRET);
      expect(await v2.getSecret("lgn_none")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects tampering and ciphertext swapped between logins", async () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const vault = createVault({ db, dir, protector: fileProtector() });
      vault.upsertLogin(login("lgn_a"));
      vault.upsertLogin(login("lgn_b"));
      await vault.setSecret("lgn_a", { password: "aaaa-secret" });
      await vault.setSecret("lgn_b", { password: "bbbb-secret" });
      const a = db.get<{ nonce: string; tag: string; body: string }>("SELECT nonce, tag, body FROM security_secrets WHERE login_id = 'lgn_a'")!;
      db.run("UPDATE security_secrets SET nonce = ?, tag = ?, body = ? WHERE login_id = 'lgn_b'", [a.nonce, a.tag, a.body]);
      await expect(vault.getSecret("lgn_b")).rejects.toThrow(/cannot be decrypted/);
      const body = Buffer.from(a.body, "base64");
      body[0] = body[0]! ^ 1;
      db.run("UPDATE security_secrets SET body = ? WHERE login_id = 'lgn_a'", [body.toString("base64")]);
      await expect(vault.getSecret("lgn_a")).rejects.toThrow(/cannot be decrypted/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to mint a new key when the key file is lost but secrets exist", async () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const v1 = createVault({ db, dir, protector: fileProtector() });
      v1.upsertLogin(login());
      await v1.setSecret("lgn_gsc", SECRET);
      rmSync(join(dir, "master.key"));
      const v2 = createVault({ db, dir, protector: fileProtector() });
      await expect(v2.getSecret("lgn_gsc")).rejects.toThrow(/missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes a login together with its secret", async () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const vault = createVault({ db, dir, protector: fileProtector() });
      vault.upsertLogin(login());
      await vault.setSecret("lgn_gsc", SECRET);
      await vault.removeLogin("lgn_gsc");
      expect(vault.logins()).toEqual([]);
      expect(await vault.getSecret("lgn_gsc")).toBeUndefined();
      await expect(vault.setSecret("lgn_gsc", SECRET)).rejects.toThrow(/not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.runIf(process.platform === "win32")("vault (Windows DPAPI)", () => {
  it("wraps the master key with DPAPI and round-trips secrets", async () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const vault = createVault({ db, dir, protector: dpapiProtector() });
      expect(vault.keyKind()).toBe("dpapi");
      vault.upsertLogin(login());
      await vault.setSecret("lgn_gsc", SECRET);
      const keyFile = JSON.parse(readFileSync(join(dir, "master.key"), "utf8")) as { kind: string; blob: string };
      expect(keyFile.kind).toBe("dpapi");
      expect(Buffer.from(keyFile.blob, "base64").length).toBeGreaterThan(100);
      const reopened = createVault({ db, dir, protector: dpapiProtector() });
      expect(await reopened.getSecret("lgn_gsc")).toEqual(SECRET);
      expect(scanForPlaintext(dir, db, Object.values(SECRET))).toEqual([]);
      await expect(createVault({ db, dir, protector: fileProtector() }).getSecret("lgn_gsc")).rejects.toThrow(/protected with dpapi/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("vault audit", () => {
  it("does not log a routine login check that changes nothing but lastCheckedAt", () => {
    const dir = tempDir();
    try {
      const db = Db.memory();
      const audit = createAuditLog({ db });
      const vault = createVault({ db, dir, protector: fileProtector(), audit });
      const l = vault.upsertLogin(login());
      vault.upsertLogin({ ...l, lastCheckedAt: nowIso() });
      vault.upsertLogin({ ...l, lastCheckedAt: nowIso(), status: "expired" });
      expect(audit.list().map((e) => e.action)).toEqual(["login.created", "login.updated"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("vault v2", () => {
  const withDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = tempDir();
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("never replaces an existing master key file", () => withDir(async (dir) => {
    const path = join(dir, "master.key");
    expect(createKeyFile(path, { v: 1, kind: "file", blob: "AAAA", createdAt: nowIso() })).toBe(true);
    expect(createKeyFile(path, { v: 1, kind: "file", blob: "BBBB", createdAt: nowIso() })).toBe(false);
    expect(readKeyFile(path)?.blob).toBe("AAAA");
    expect(readdirSync(dir)).toEqual(["master.key"]);
  }));

  it("two vaults creating the first key at the same moment end up with one key", () => withDir(async (dir) => {
    const db = Db.memory();
    const a = createVault({ db, dir, protector: fileProtector() });
    const b = createVault({ db, dir, protector: fileProtector() });
    a.upsertLogin(login("lgn_a"));
    b.upsertLogin(login("lgn_b"));
    await Promise.all([a.setSecret("lgn_a", { token: "aaaa-1" }), b.setSecret("lgn_b", { token: "bbbb-2" })]);
    const c = createVault({ db, dir, protector: fileProtector() });
    expect(await c.getSecret("lgn_a")).toEqual({ token: "aaaa-1" });
    expect(await c.getSecret("lgn_b")).toEqual({ token: "bbbb-2" });
  }));

  it("ensureKey creates the master key once, up front", () => withDir(async (dir) => {
    const vault = createVault({ db: Db.memory(), dir, protector: fileProtector() });
    await vault.ensureKey();
    const first = readFileSync(join(dir, "master.key"), "utf8");
    await createVault({ db: Db.memory(), dir, protector: fileProtector() }).ensureKey();
    expect(readFileSync(join(dir, "master.key"), "utf8")).toBe(first);
  }));

  it("stores provider keys as login provider-<id> with { apiKey }", () => withDir(async (dir) => {
    const db = Db.memory();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector(), audit });
    expect(vault.hasProviderKey("openai")).toBe(false);
    const l = await vault.setProviderKey("openai", "  sk-test-123456  ", "user");
    expect(l).toMatchObject({ id: providerLoginId("openai"), kind: "api-key", service: "provider:openai", status: "ok" });
    expect(await vault.getSecret(providerLoginId("openai"))).toEqual({ [PROVIDER_KEY_FIELD]: "sk-test-123456" });
    expect(vault.hasProviderKey("openai")).toBe(true);
    await expect(vault.setSecret(providerLoginId("openai"), { key: "sk-wrong-field" })).rejects.toMatchObject({ status: 400 });
    await expect(vault.setProviderKey("mistral", "   ")).rejects.toMatchObject({ status: 400 });
    expect(vault.getLogin(providerLoginId("mistral"))).toBeUndefined();
    expect(audit.list().map((e) => `${e.actor} ${e.action}`)).toEqual(["user login.created", "user vault.secret.set"]);
  }));

  it("checks the browser-session layout the computer package reads", () => withDir(async (dir) => {
    const vault = createVault({ db: Db.memory(), dir, protector: fileProtector() });
    vault.upsertLogin({ ...login("lgn_site"), kind: "browser-session", sites: ["example.nl"] });
    await expect(vault.setSecret("lgn_site", { cookie: "sid=1" })).rejects.toMatchObject({ status: 400 });
    await expect(vault.setSecret("lgn_site", { storageState: "[1,2]" })).rejects.toMatchObject({ status: 400 });
    const session = { storageState: JSON.stringify({ cookies: [], origins: [] }), savedAt: nowIso(), userAgent: "UA", source: "station" };
    await vault.setSecret("lgn_site", session);
    expect(await vault.getSecret("lgn_site")).toEqual(session);
  }));

  it("answers expected failures with a status for the API", () => withDir(async (dir) => {
    const vault = createVault({ db: Db.memory(), dir, protector: fileProtector() });
    await expect(vault.setSecret("lgn_none", { a: "b" })).rejects.toBeInstanceOf(ServiceError);
    await expect(vault.setSecret("lgn_none", { a: "b" })).rejects.toMatchObject({ status: 404, code: "not-found" });
    vault.upsertLogin(login());
    await expect(vault.setSecret("lgn_gsc", { n: 1 as unknown as string })).rejects.toMatchObject({ status: 400 });
    let err: unknown;
    try {
      vault.upsertLogin({ ...login(), kind: "smoke-signal" as never });
    } catch (e) {
      err = e;
    }
    expect(errorStatus(err)).toBe(400);
  }));

  it("audits as system:security unless told who acted", () => withDir(async (dir) => {
    const db = Db.memory();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector(), audit });
    vault.upsertLogin(login());
    vault.upsertLogin({ ...login(), status: "expired" }, "user:dev_phone");
    await vault.removeLogin("lgn_gsc", "user");
    expect(audit.list().map((e) => `${e.actor} ${e.action}`)).toEqual(["system:security login.created", "user:dev_phone login.updated", "user login.removed"]);
  }));
});
