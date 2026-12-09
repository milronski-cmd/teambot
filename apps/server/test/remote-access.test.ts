import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Api } from "@teambot/contracts";
import { authenticate } from "../src/auth.ts";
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

  it("gives the iPhone app's routes the same answers as before: plain /approvals stays pending-only", async () => {
    const { app, fromPhone } = twoDoors();
    const phone = await pairPhone(app);
    const pending = (await (await app.req(`${P}/approvals`)).json()) as { id: string }[];
    expect(pending.length).toBeGreaterThan(1);
    expect((await app.req(`${P}/approvals/${pending[0]!.id}`, { method: "POST", json: { approve: false } })).status).toBe(200);
    for (const [path, schema] of [
      ["/today", Api.today.response],
      ["/approvals", Api.approvals.response],
      ["/decisions", Api.decisions.response],
      ["/providers", Api.providers.response],
    ] as const) {
      const res = await fromPhone(`${P}${path}`, { token: phone.token });
      expect(res.status, path).toBe(200);
      const body = schema.parse(await res.json());
      if (path === "/approvals") {
        expect((body as { status: string }[]).every((a) => a.status === "pending")).toBe(true);
        expect((body as { id: string }[]).map((a) => a.id)).toEqual(pending.slice(1).map((a) => a.id));
      }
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

  it("serves a small sign-in page instead: none of the dashboard, a strict CSP, the device's language", async () => {
    const { fromPhone } = twoDoors({ on: true }, { webDistDir: web() });
    const res = await fromPhone("/team", { headers: { "accept-language": "nl-NL,nl;q=0.9" } });
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const html = await res.text();
    expect(html).toContain('lang="nl"');
    expect(html).toContain("alleen voor apparaten die met TeamBot op deze pc gekoppeld zijn");
    expect(html).not.toContain('<div id="root">');
    const csp = res.headers.get("content-security-policy")!;
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
    expect(csp).toContain(`script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    const en = await (await fromPhone("/", { headers: { "accept-language": "en-GB" } })).text();
    expect(en).toContain("This dashboard is only for devices paired with TeamBot on this PC");
  });

  it("gives a paired device the dashboard after a same-origin cookie exchange, with no token in any URL", async () => {
    const { app, fromPhone } = twoDoors({ on: true }, { webDistDir: web() });
    const phone = await pairPhone(app);
    const origin = { origin: "http://192.168.1.20:4848" };
    const session = await fromPhone(`${P}/devices/dashboard-session`, { method: "POST", token: phone.token, headers: origin });
    expect(session.status).toBe(200);
    const cookie = session.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^tb_device=/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/");
    expect(cookie).not.toMatch(/Domain=/i);
    // It survives an app restart: a persistent cookie of 30 days, not a session cookie.
    expect(cookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    expect(cookie).not.toMatch(/Expires=/i);
    const jar = { cookie: cookie.split(";")[0]! };

    const page = await fromPhone("/team", { headers: jar });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<div id="root">');
    expect(await (await fromPhone("/assets/app.js", { headers: jar })).text()).toBe("console.log('dashboard')");
    expect((await fromPhone(`${P}/today`, { headers: jar })).status).toBe(200);
  });

  it("hands the cookie out only to a paired device's own page", async () => {
    const { app, fromPhone } = twoDoors({ on: true }, { webDistDir: web() });
    const phone = await pairPhone(app);
    const ask = (headers: Record<string, string>, token?: string) => fromPhone(`${P}/devices/dashboard-session`, { method: "POST", headers, ...(token ? { token } : {}) });
    expect((await ask({}, phone.token)).status).toBe(403);
    expect((await ask({ origin: "http://evil.example" }, phone.token)).status).toBe(403);
    expect((await ask({ origin: "http://192.168.1.20:5173" }, phone.token)).status).toBe(403);
    expect((await ask({ origin: "http://192.168.1.20:4848" })).status).toBe(401);
    expect((await ask({ origin: "http://192.168.1.20:4848", cookie: `tb_device=${phone.token}` })).status).toBe(401);
    const local = await app.req(`${P}/devices/dashboard-session`, { method: "POST", headers: { origin: ORIGIN } });
    expect(local.status).toBe(403);
    expect(await local.json()).toMatchObject({ error: "device-only" });
  });

  it("the device cookie only reads: no write, no local-only route, and nothing once revoked or with network access off", async () => {
    const network = { on: true };
    const { app, fromPhone } = twoDoors(network, { webDistDir: web() });
    const phone = await pairPhone(app);
    const jar = { cookie: `tb_device=${encodeURIComponent(phone.token)}` };
    expect((await fromPhone(`${P}/approvals`, { headers: jar })).status).toBe(200);
    expect((await fromPhone(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true }, headers: jar })).status).toBe(401);
    expect((await fromPhone(`${P}/stop-all`, { method: "POST", headers: jar })).status).toBe(401);
    expect((await fromPhone(`${P}/logins/lgn_demo_wp/station/live`, { headers: jar })).status).toBe(403);
    expect((await app.anon(`${P}/stop-all`, { method: "POST", headers: jar })).status).toBe(401);

    network.on = false;
    expect((await fromPhone("/team", { headers: jar })).status).toBe(403);
    network.on = true;
    expect((await app.req(`${P}/devices/${phone.deviceId}`, { method: "DELETE" })).status).toBe(200);
    const after = await fromPhone("/team", { headers: jar });
    expect(after.status).toBe(401);
    expect(await after.text()).not.toContain('<div id="root">');
  });
});

describe("GET /hello: is this the PC the phone paired with?", () => {
  it("answers from another host without a token, with a proof only for a device this engine paired", async () => {
    const network = { on: true };
    const { app, fromPhone } = twoDoors(network);
    const phone = await pairPhone(app);
    const nonce = "n0nce_0123456789abcdef";
    const res = await fromPhone(`${P}/hello?device=${phone.deviceId}&nonce=${nonce}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const key = createHash("sha256").update(phone.token).digest();
    const proof = createHmac("sha256", key).update(`teambot-hello-v1\n${phone.deviceId}\n${nonce}`).digest("hex");
    expect(await res.json()).toEqual({ teambot: 5, version: expect.any(String), proof });

    expect(await (await fromPhone(`${P}/hello?device=dev_somebody_else&nonce=${nonce}`)).json()).toEqual({ teambot: 5, version: expect.any(String) });
    expect(await (await fromPhone(`${P}/hello`)).json()).not.toHaveProperty("proof");
    expect((await fromPhone(`${P}/hello?device=${phone.deviceId}&nonce=short`)).status).toBe(400);
    expect((await app.req(`${P}/devices/${phone.deviceId}`, { method: "DELETE" })).status).toBe(200);
    expect(await (await fromPhone(`${P}/hello?device=${phone.deviceId}&nonce=${nonce}`)).json()).not.toHaveProperty("proof");
    network.on = false;
    expect((await fromPhone(`${P}/hello`)).status).toBe(403);
  });
});

describe("authenticate and the device cookie", () => {
  const device = { id: "dev_1", name: "iPhone", platform: "ios" as const, pairedAt: "", revoked: false };
  const a = { sessionToken: TOKEN, verifyDeviceToken: (t: string) => (t === "tbd_ok" ? device : undefined) };
  const req = (method: string) => ({ cookie: "tb_device=tbd_ok", remoteAddress: "192.168.1.30", hosts: ["192.168.1.20:4848"], method });

  it("accepts it on GET and HEAD only", () => {
    expect(authenticate(a, req("GET"))).toMatchObject({ ok: true, principal: { kind: "device", via: "cookie" } });
    expect(authenticate(a, req("HEAD"))).toMatchObject({ ok: true });
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) expect(authenticate(a, req(m))).toMatchObject({ ok: false, status: 401 });
    expect(authenticate(a, { ...req("GET"), method: undefined })).toMatchObject({ ok: false });
    expect(authenticate(a, { ...req("GET"), cookie: "tb_device=tbd_wrong" })).toMatchObject({ ok: false, status: 401 });
  });
});

/** Runs the sign-in page's script against fake browser objects. */
async function runLockScript(opts: { token?: string; session?: number; pair?: { status: number; token?: string }; lastEnter?: number }) {
  t?.fakes.close();
  if (dist) rmSync(dist, { recursive: true, force: true });
  dist = mkdtempSync(join(tmpdir(), "tb-web-lock-"));
  writeFileSync(join(dist, "index.html"), "<!doctype html>");
  t = makeApp({ networkAccess: () => true, remoteAddress: () => PHONE_IP, webDistDir: dist });
  const html = await (await t.app.request("http://192.168.1.20:4848/", { headers: { "accept-language": "en" } })).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!;
  const store = new Map<string, string>(opts.token ? [["teambot.token", opts.token]] : []);
  const session = new Map<string, string>(opts.lastEnter ? [["teambot.enter", String(opts.lastEnter)]] : []);
  const msg = { textContent: "" };
  let submit: ((e: { preventDefault(): void }) => void) | undefined;
  const form = { hidden: true, elements: { code: { value: " abcd 2345 " } }, addEventListener: (_: string, fn: typeof submit) => (submit = fn) };
  const calls: { url: string; init: { method: string; headers: Record<string, string>; body?: string } }[] = [];
  const fetch = vi.fn(async (url: string, init: (typeof calls)[number]["init"]) => {
    calls.push({ url, init });
    if (url.endsWith("/devices/pair")) return { ok: opts.pair!.status === 200, status: opts.pair!.status, json: async () => ({ token: opts.pair!.token }) };
    return { ok: opts.session === 200, status: opts.session ?? 401 };
  });
  const location = { reload: vi.fn() };
  const storage = (m: Map<string, string>) => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) });
  new Function("document", "localStorage", "sessionStorage", "fetch", "location", script)(
    { getElementById: (id: string) => (id === "msg" ? msg : form) },
    storage(store),
    storage(session),
    fetch,
    location,
  );
  const settle = () => new Promise((r) => setTimeout(r, 5));
  await settle();
  return { msg, form, calls, location, store, submit: async () => (submit!({ preventDefault() {} }), await settle()) };
}

describe("the sign-in page's script", () => {
  it("trades the token the iPhone app stored for the cookie (token in a header) and reloads into the dashboard", async () => {
    const r = await runLockScript({ token: "tbd_phone", session: 200 });
    expect(r.calls).toEqual([{ url: "/api/v1/devices/dashboard-session", init: expect.objectContaining({ method: "POST", headers: { authorization: "Bearer tbd_phone" } }) }]);
    expect(r.location.reload).toHaveBeenCalledOnce();
  });

  it("shows the message and the code form for a refused or missing token, and does not loop", async () => {
    for (const r of [await runLockScript({ token: "tbd_revoked", session: 401 }), await runLockScript({}), await runLockScript({ token: "tbd_phone", session: 200, lastEnter: Date.now() })]) {
      expect(r.location.reload).not.toHaveBeenCalled();
      expect(r.form.hidden).toBe(false);
      expect(r.msg.textContent).toMatch(/only for devices paired|could not open the dashboard/);
    }
  });

  it("pairs a browser with a code, keeps the token and enters", async () => {
    const r = await runLockScript({ pair: { status: 200, token: "tbd_browser" }, session: 200 });
    await r.submit();
    expect(JSON.parse(r.calls[0]!.init.body!)).toEqual({ code: "ABCD2345", name: "Browser", platform: "web" });
    expect(r.store.get("teambot.token")).toBe("tbd_browser");
    expect(r.calls[1]!.init.headers).toEqual({ authorization: "Bearer tbd_browser" });
    expect(r.location.reload).toHaveBeenCalledOnce();
    const wrong = await runLockScript({ pair: { status: 400 } });
    await wrong.submit();
    expect(wrong.msg.textContent).toBe("This code is wrong or has expired. Make a new code on your PC.");
  });
});

