import { describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { createAuditLog, verifyChain, GENESIS_HASH } from "../src/index.ts";

describe("audit log", () => {
  it("chains entries and verifies", () => {
    const db = Db.memory();
    const log = createAuditLog({ db });
    const a = log.append("user", "login.created", "lgn_1", { service: "gsc" });
    const b = log.append("agent:agt_1", "tool.call", "web_fetch", { ok: true });
    expect(a.seq).toBe(1);
    expect(a.prevHash).toBe(GENESIS_HASH);
    expect(b.prevHash).toBe(a.hash);
    expect(log.verify()).toEqual({ ok: true });
    expect(log.list().map((e) => e.action)).toEqual(["login.created", "tool.call"]);
    expect(log.list(2).map((e) => e.seq)).toEqual([2]);
  });

  it("an empty log verifies (nothing to prove is fine)", () => {
    expect(createAuditLog({ db: Db.memory() }).verify()).toEqual({ ok: true });
  });

  it("detects an edited entry", () => {
    const db = Db.memory();
    const log = createAuditLog({ db });
    for (let i = 0; i < 5; i++) log.append("user", "x", String(i), { i });
    db.run("UPDATE security_audit SET data = ? WHERE seq = 3", [JSON.stringify({ i: 99 })]);
    expect(log.verify()).toEqual({ ok: false, brokenAt: 3 });
  });

  it("detects a deleted entry and a rewritten actor", () => {
    const db = Db.memory();
    const log = createAuditLog({ db });
    for (let i = 0; i < 4; i++) log.append("user", "x", undefined, { i });
    db.run("DELETE FROM security_audit WHERE seq = 2");
    expect(log.verify()).toEqual({ ok: false, brokenAt: 2 });

    const db2 = Db.memory();
    const log2 = createAuditLog({ db: db2 });
    for (let i = 0; i < 3; i++) log2.append("user", "x", undefined, { i });
    db2.run("UPDATE security_audit SET actor = 'agent:evil' WHERE seq = 1");
    expect(log2.verify()).toEqual({ ok: false, brokenAt: 1 });
  });

  it("verifies across pages", () => {
    const db = Db.memory();
    const log = createAuditLog({ db });
    for (let i = 0; i < 2100; i++) log.append("system", "tick", undefined, { i });
    expect(log.verify()).toEqual({ ok: true });
    db.run("UPDATE security_audit SET action = 'tock' WHERE seq = 2050");
    expect(log.verify()).toEqual({ ok: false, brokenAt: 2050 });
  });

  it("masks values under secret-looking keys", () => {
    const log = createAuditLog({ db: Db.memory() });
    const e = log.append("system", "x", undefined, { password: "hunter22", nested: { apiKey: "sk-123456" }, keep: "ok" });
    expect(JSON.stringify(e.data)).not.toContain("hunter22");
    expect(JSON.stringify(e.data)).not.toContain("sk-123456");
    expect(e.data.keep).toBe("ok");
  });

  it("verifyChain is usable on exported entries", () => {
    const log = createAuditLog({ db: Db.memory() });
    log.append("a", "b");
    log.append("a", "c");
    const entries = log.list();
    expect(verifyChain(entries).ok).toBe(true);
    expect(verifyChain([entries[1]!, entries[0]!])).toEqual({ ok: false, brokenAt: 1 });
  });
});

describe("audit log redaction", () => {
  it("keeps token counters readable and masks secret-keyed values of any shape", () => {
    const log = createAuditLog({ db: Db.memory() });
    const e = log.append("system", "usage", undefined, { inputTokens: 1200, tokens: 1500, cookies: ["sid=abcdef"], credentials: { user: "a", pass: "b" }, accessToken: "tok-123456" });
    expect(e.data).toMatchObject({ inputTokens: 1200, tokens: 1500, cookies: "[redacted]", credentials: "[redacted]", accessToken: "[redacted]" });
    expect(log.verify()).toEqual({ ok: true });
  });
});
