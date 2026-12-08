import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authenticate, createSessionToken, isLoopbackAddress, isLoopbackHost, isLoopbackOrigin } from "../src/auth.ts";
import { makeApp, TOKEN, type TestApp } from "./helpers.ts";

let t: TestApp;
afterEach(() => t?.fakes.close());
const P = "/api/v1";

describe("loopback helpers", () => {
  it("recognises loopback addresses, hosts and origins only", () => {
    expect(["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"].every(isLoopbackAddress)).toBe(true);
    expect(["192.168.1.5", "::ffff:10.0.0.1", "", undefined, "128.0.0.1"].some((a) => isLoopbackAddress(a))).toBe(false);
    expect(["localhost:18420", "127.0.0.1", "[::1]:80", "LOCALHOST"].every(isLoopbackHost)).toBe(true);
    expect(["evil.example", "localhost.evil.example", "127.0.0.1.nip.io", ""].some(isLoopbackHost)).toBe(false);
    expect(isLoopbackOrigin("http://localhost:5173")).toBe(true);
    expect(isLoopbackOrigin("https://127.0.0.1")).toBe(true);
    expect(isLoopbackOrigin("http://evil.example")).toBe(false);
    expect(isLoopbackOrigin("file://")).toBe(false);
    expect(isLoopbackOrigin("app://desktop", ["app://desktop"])).toBe(true);
  });

  it("writes a fresh random session token to TEAMBOT_HOME on every start", () => {
    const home = mkdtempSync(join(tmpdir(), "tb-auth-"));
    try {
      const a = createSessionToken({ home });
      const b = createSessionToken({ home });
      expect(a.token).not.toBe(b.token);
      expect(a.token.length).toBeGreaterThanOrEqual(40);
      expect(readFileSync(join(home, "session-token"), "utf8")).toBe(b.token);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects the session token over a non-loopback connection or host", () => {
    const a = { sessionToken: TOKEN };
    const auth = `Bearer ${TOKEN}`;
    expect(authenticate(a, { authorization: auth, remoteAddress: "127.0.0.1", hosts: ["127.0.0.1:1"] })).toMatchObject({ ok: true });
    expect(authenticate(a, { authorization: auth, remoteAddress: "192.168.1.20", hosts: ["127.0.0.1:1"] })).toMatchObject({ ok: false, status: 403 });
    expect(authenticate(a, { authorization: auth, remoteAddress: "127.0.0.1", hosts: ["evil.example"] })).toMatchObject({ ok: false, status: 403 });
    expect(authenticate(a, { authorization: "Bearer wrong", remoteAddress: "127.0.0.1", hosts: ["localhost"] })).toMatchObject({ ok: false, status: 401 });
  });
});

describe("HTTP auth", () => {
  it("requires a token everywhere except health, bootstrap and pairing", async () => {
    t = makeApp();
    expect((await t.anon(`${P}/health`)).status).toBe(200);
    expect((await t.anon(`${P}/agents`)).status).toBe(401);
    expect((await t.anon(`${P}/events`)).status).toBe(401);
    expect((await t.anon(`${P}/stop-all`, { method: "POST" })).status).toBe(401);
    expect((await t.req(`${P}/agents`)).status).toBe(200);
  });

  it("bootstrap hands out the token and an HttpOnly SameSite=Strict cookie to loopback callers only", async () => {
    t = makeApp();
    const res = await t.anon(`${P}/session`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: TOKEN });
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const viaCookie = await t.anon(`${P}/agents`, { headers: { cookie: cookie.split(";")[0]! } });
    expect(viaCookie.status).toBe(200);
  });

  it("bootstrap refuses DNS rebinding (foreign Host), foreign origins and remote connections", async () => {
    t = makeApp();
    expect((await t.anon(`${P}/session`, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await t.anon(`http://evil.example${P}/session`)).status).toBe(403);
    expect((await t.anon(`${P}/session`, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    t.fakes.close();
    t = makeApp({ remote: "192.168.1.30" });
    expect((await t.anon(`${P}/session`)).status).toBe(403);
    t.fakes.close();
    t = makeApp({ allowLoopbackBootstrap: false });
    expect((await t.anon(`${P}/session`)).status).toBe(403);
  });

  it("refuses cookie auth from a foreign origin (CSRF) but allows loopback origins", async () => {
    t = makeApp();
    const cookie = `tb_session=${TOKEN}`;
    expect((await t.anon(`${P}/stop-all`, { method: "POST", headers: { cookie, origin: "https://evil.example" } })).status).toBe(403);
    expect((await t.anon(`${P}/agents`, { headers: { cookie, origin: "http://localhost:5173" } })).status).toBe(200);
  });

  it("answers 401, not 500, to a malformed cookie", async () => {
    t = makeApp();
    expect((await t.anon(`${P}/agents`, { headers: { cookie: "tb_session=%E0%A4%A" } })).status).toBe(401);
  });

  it("CORS only reflects loopback origins", async () => {
    t = makeApp();
    const ok = await t.anon(`${P}/agents`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "GET" } });
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(ok.headers.get("access-control-allow-credentials")).toBe("true");
    const bad = await t.anon(`${P}/agents`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("phones pair with a single-use code, then use their device token from any network", async () => {
    t = makeApp();
    const { code } = (await (await t.req(`${P}/devices/pairing-code`, { method: "POST" })).json()) as { code: string };
    const paired = (await (await t.anon(`${P}/devices/pair`, { method: "POST", json: { code: code.toLowerCase(), name: "Telefoon", platform: "ios" } })).json()) as { token: string; device: { id: string } };
    expect(paired.token).toBeTruthy();
    expect((await t.anon(`${P}/devices/pair`, { method: "POST", json: { code, name: "Tweede", platform: "ios" } })).status).toBe(400);

    const phone = (path: string, init: RequestInit = {}) => t.app.request(`http://192.168.1.10:18420${path}`, { ...init, headers: { ...(init.headers as object), authorization: `Bearer ${paired.token}` } });
    expect((await phone(`${P}/approvals`)).status).toBe(200);
    const decided = (await (await phone(`${P}/approvals/apr_demo_meta_title`, { method: "POST", body: JSON.stringify({ approve: true }), headers: { "content-type": "application/json" } })).json()) as { decidedVia: string };
    expect(decided.decidedVia).toBe("phone");
    expect((await phone(`${P}/devices/pairing-code`, { method: "POST" })).status).toBe(403);
    expect((await phone(`${P}/providers/openai/key`, { method: "PUT", body: JSON.stringify({ key: "sk-123456789" }), headers: { "content-type": "application/json" } })).status).toBe(403);
    expect((await phone(`${P}/devices/dev_demo_iphone`, { method: "DELETE" })).status).toBe(403);
    expect((await phone(`${P}/devices/${paired.device.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await phone(`${P}/approvals`)).status).toBe(401);
  });

  it("rate-limits pairing attempts per address", async () => {
    t = makeApp();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await t.anon(`${P}/devices/pair`, { method: "POST", json: { code: `WRONG${i}XX`, name: "x", platform: "ios" } })).status);
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it("never echoes request bodies in errors", async () => {
    t = makeApp();
    const res = await t.req(`${P}/providers/openai/key`, { method: "PUT", json: { key: "zq1" } });
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain("zq1");
  });
});
