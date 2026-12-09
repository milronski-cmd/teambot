import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ORIGIN, TOKEN, makeApp, pairPhone, type TestApp } from "./helpers.ts";

const P = "/api/v1";
const PHONE_IP = "192.168.1.30";

let t: TestApp | undefined;
let dist: string | undefined;
afterEach(() => {
  t?.fakes.close();
  t = undefined;
  if (dist) rmSync(dist, { recursive: true, force: true });
  dist = undefined;
});

/** One app, two doors: requests from this PC (loopback) and from a phone on the LAN (PHONE_IP). */
function twoDoors(network: { on: boolean } = { on: true }, extra: { webDistDir?: string } = {}) {
  let remote = "127.0.0.1";
  const app = makeApp({ remoteAddress: () => remote, networkAccess: () => network.on, ...extra });
  t = app;
  const fromPhone = (path: string, init: RequestInit & { json?: unknown; token?: string } = {}) => {
    remote = PHONE_IP;
    const headers = new Headers(init.headers);
    if (init.token) headers.set("authorization", `Bearer ${init.token}`);
    const { json, token: _t, ...rest } = init;
    if (json !== undefined) headers.set("content-type", "application/json");
    const res = app.app.request(`http://192.168.1.20:4848${path}`, { ...rest, headers, ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
    remote = "127.0.0.1";
    return Promise.resolve(res);
  };
  return { app, fromPhone };
}

describe("other hosts while network access is off", () => {
  it("refuses everything, also health, pairing and a valid device token", async () => {
    const { app, fromPhone } = twoDoors({ on: false });
    const phone = await pairPhone(app);
    for (const [path, init] of [
      [`${P}/health`, {}],
      [`${P}/devices/pair`, { method: "POST", json: { code: "ABCD2345", name: "x", platform: "ios" } }],
      [`${P}/approvals`, { token: phone.token }],
      [`${P}/events`, { token: phone.token }],
    ] as const) {
      const res = await fromPhone(path, init);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ error: "network-access-off" });
    }
    expect((await app.req(`${P}/approvals`)).status).toBe(200);
  });

  it("refuses a loopback connection under a foreign host name (a proxy such as Tailscale Serve, DNS rebinding)", async () => {
    t = makeApp({ networkAccess: () => false });
    const phone = await pairPhone(t);
    const res = await t.anon(`${P}/approvals`, { headers: { host: "mypc.tailnet.ts.net", authorization: `Bearer ${phone.token}` } });
    expect(res.status).toBe(403);
  });

  it("follows the saved setting when no override is given", async () => {
    let remote = "127.0.0.1";
    t = makeApp({ remoteAddress: () => remote });
    const phone = await pairPhone(t);
    const call = async () => {
      remote = PHONE_IP;
      const res = await t!.app.request(`http://192.168.1.20:4848${P}/approvals`, { headers: { authorization: `Bearer ${phone.token}` } });
      remote = "127.0.0.1";
      return res.status;
    };
    expect(await call()).toBe(403);
    const settings = (await (await t.req(`${P}/settings`)).json()) as Record<string, unknown>;
    expect(settings.network).toEqual({ enabled: false });
    expect((await t.req(`${P}/settings`, { method: "PUT", json: { ...settings, network: { enabled: true } } })).status).toBe(200);
    expect(await call()).toBe(200);
  });
});

describe("other hosts while network access is on", () => {
  it("lets a phone find the engine and pair without a token", async () => {
    const { app, fromPhone } = twoDoors();
    expect((await fromPhone(`${P}/health`)).status).toBe(200);
    const { code } = (await (await app.req(`${P}/devices/pairing-code`, { method: "POST" })).json()) as { code: string };
    const paired = await fromPhone(`${P}/devices/pair`, { method: "POST", json: { code, name: "iPhone", platform: "ios" } });
    expect(paired.status).toBe(200);
    const { token } = (await paired.json()) as { token: string };
    expect((await fromPhone(`${P}/approvals`, { token })).status).toBe(200);
  });

  it("answers 401 to everything else without a device token, also a webhook and the session bootstrap", async () => {
    const { fromPhone } = twoDoors();
    for (const [path, init] of [
      [`${P}/approvals`, {}],
      [`${P}/today`, {}],
      [`${P}/session`, {}],
      [`${P}/events`, {}],
      [`${P}/hooks/forms/contact`, { method: "POST", json: {} }],
      [`${P}/stop-all`, { method: "POST" }],
      [`${P}/devices/pairing-code`, { method: "POST" }],
      [`${P}/agents`, { method: "OPTIONS", headers: { origin: "http://192.168.1.20:4848", "access-control-request-method": "GET" } }],
    ] as const) {
      const res = await fromPhone(path, init);
      expect(res.status, `${init && "method" in init ? init.method : "GET"} ${path}`).toBe(401);
    }
  });

  it("never accepts the local session token from another host", async () => {
    const { fromPhone } = twoDoors();
    expect((await fromPhone(`${P}/agents`, { token: TOKEN })).status).toBe(401);
    expect((await fromPhone(`${P}/agents`, { headers: { cookie: `tb_session=${TOKEN}` } })).status).toBe(401);
    expect((await fromPhone(`${P}/events?access_token=${TOKEN}`)).status).toBe(401);
  });

  it("never accepts a token in the URL from another host, also not a valid device token", async () => {
    const { app, fromPhone } = twoDoors();
    const phone = await pairPhone(app);
    expect((await fromPhone(`${P}/events?access_token=${phone.token}`)).status).toBe(401);
    expect((await fromPhone(`${P}/computers/agt_demo_seo/live?access_token=${phone.token}`)).status).toBe(401);
  });

  it("keeps a device token out of every local-only route", async () => {
    const { app, fromPhone } = twoDoors();
    const phone = await pairPhone(app);
    const settings = await (await app.req(`${P}/settings`)).json();
    for (const [path, init] of [
      [`${P}/settings`, { method: "PUT", json: settings }],
      [`${P}/devices/pairing-code`, { method: "POST" }],
      [`${P}/providers/openai/key`, { method: "PUT", json: { key: "sk-1234567890" } }],
      [`${P}/logins/lgn_demo_wp/secret`, { method: "PUT", json: { secret: { password: "x" } } }],
      [`${P}/system/shutdown`, { method: "POST" }],
      [`${P}/presence`, { method: "POST", json: { idleSeconds: 1, locked: false } }],
      [`${P}/host/allow`, { method: "POST", json: {} }],
      [`${P}/logins/lgn_demo_wp/station/live`, {}],
    ] as const) {
      const res = await fromPhone(path, { ...init, token: phone.token });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ error: "local-only" });
    }
  });

  it("refuses a revoked device at once", async () => {
    const { app, fromPhone } = twoDoors();
    const phone = await pairPhone(app);
    expect((await fromPhone(`${P}/today`, { token: phone.token })).status).toBe(200);
    expect((await app.req(`${P}/devices/${phone.deviceId}`, { method: "DELETE" })).status).toBe(200);
    expect((await fromPhone(`${P}/today`, { token: phone.token })).status).toBe(401);
  });

  it("rate-limits tokenless requests per address", async () => {
    let remote = PHONE_IP;
    t = makeApp({ remoteAddress: () => remote, networkAccess: () => true });
    const health = () => t!.app.request(`http://192.168.1.20:4848${P}/health`);
    const statuses: number[] = [];
    for (let i = 0; i < 62; i++) statuses.push((await health()).status);
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(60)).toEqual([429, 429]);
    remote = "192.168.1.31";
    expect((await health()).status).toBe(200);
  });
});

describe("pairing from other hosts", () => {
  it("rate-limits wrong codes per address; another address can still pair", async () => {
    let remote = PHONE_IP;
    t = makeApp({ remoteAddress: () => remote, networkAccess: () => true });
    const pair = (code: string) => t!.app.request(`http://192.168.1.20:4848${P}/devices/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, name: "x", platform: "ios" }) });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await pair(`WRONG${i}XX`)).status);
    expect(statuses.slice(0, 10).every((s) => s === 400)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);

    remote = "127.0.0.1";
    const { code } = (await (await t.req(`${P}/devices/pairing-code`, { method: "POST" })).json()) as { code: string };
    remote = PHONE_IP;
    expect((await pair(code)).status).toBe(429);
    remote = "192.168.1.31";
    expect((await pair(code)).status).toBe(200);
  });
});

describe("the dashboard and other hosts", () => {
  function web() {
    dist = mkdtempSync(join(tmpdir(), "tb-web-remote-"));
    mkdirSync(join(dist, "assets"));
    writeFileSync(join(dist, "index.html"), '<!doctype html><title>TeamBot</title><div id="root"></div>');
    writeFileSync(join(dist, "assets", "app.js"), "console.log('dashboard')");
    return dist;
  }

  it("never serves the dashboard to an unpaired host, with network access off or on", async () => {
    const network = { on: false };
    const { app, fromPhone } = twoDoors(network, { webDistDir: web() });
    for (const on of [false, true]) {
      network.on = on;
      for (const path of ["/", "/team", "/assets/app.js", "/index.html"]) {
        const res = await fromPhone(path);
        expect(res.status, `${path} with network ${on ? "on" : "off"}`).toBe(on ? 401 : 403);
        const body = await res.text();
        expect(body).not.toContain("<title>TeamBot</title><div");
        expect(body).not.toContain("console.log('dashboard')");
      }
    }
    expect((await app.anon("/team")).status).toBe(200);
    expect(await (await app.anon("/assets/app.js")).text()).toBe("console.log('dashboard')");
    // DNS rebinding: a loopback connection under a foreign host name is another host too.
    expect((await app.anon(`${ORIGIN}/team`, { headers: { host: "evil.example" } })).status).toBe(401);
    network.on = false;
    expect((await app.anon(`${ORIGIN}/team`, { headers: { host: "evil.example" } })).status).toBe(403);
  });
});
