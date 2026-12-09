import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JOB_KIND, type AgentDefinition, type ComputerSession, type Job, type JobControl, type JobHandler } from "@teambot/contracts";
import { createComputerService } from "../src/service.ts";
import type { ComputerDeps, ComputerServiceExt } from "../src/types.ts";
import { agent, cookie, ctxFor, eventBus, FakeLauncher, FakeVault, login, tempHome } from "./fakes.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));
const soon = Math.floor(Date.now() / 1000) + 3600;

let home: ReturnType<typeof tempHome>;
let launcher: FakeLauncher;
let vault: FakeVault;
let events: ReturnType<typeof eventBus>;
let agents: Map<string, AgentDefinition>;
let svc: ComputerServiceExt;

function make(over: Partial<ComputerDeps> = {}) {
  const { config, ...rest } = over;
  svc = createComputerService({
    events: events.bus,
    vault,
    agents: { get: (id) => agents.get(id) },
    launcher,
    findBrowser: () => ({ product: "chrome", executablePath: "C:/chrome.exe" }),
    hostDriver: null,
    log: () => {},
    config: { home: home.dir, locale: "nl-NL", timezoneId: "Europe/Amsterdam", idleMs: 0, stationPollMs: 10_000, ...config },
    ...rest,
  });
  return svc;
}

async function storeSession(loginId: string, cookies: ReturnType<typeof cookie>[]) {
  await vault.setSecret(loginId, { storageState: JSON.stringify({ cookies, origins: [] }), savedAt: "x", userAgent: "x", source: "station" });
}

const loginEvents = () => events.seen.filter((e) => e.type === "login.status").map((e) => e.data);
const stationEvents = () => events.seen.filter((e) => e.type === "login.station").map((e) => e.data);
const known = (...ids: string[]) => { for (const id of ids) agents.set(id, agent(id)); };

beforeEach(() => {
  home = tempHome();
  launcher = new FakeLauncher();
  vault = new FakeVault();
  events = eventBus();
  agents = new Map();
});

afterEach(async () => {
  await svc?.close();
  home.cleanup();
});

describe("agent computers", () => {
  it("starts an agent's own browser with a persistent profile and reports it", async () => {
    known("agt_1");
    make();
    const s = await svc.acquire("agt_1");
    expect(s).toMatchObject({ agentId: "agt_1", kind: "browser-profile", state: "ready", cdpUrl: "http://127.0.0.1:9001", viewUrl: "/api/v1/computers/agt_1/live" });
    expect(launcher.launches[0]).toMatchObject({ headless: true, exposeCdp: true });
    expect(launcher.launches[0]!.userDataDir).toContain("agt_1");
    expect(launcher.launches[0]!.identity).toMatchObject({ locale: "nl-NL", timezoneId: "Europe/Amsterdam" });
    expect(launcher.launches[0]!.identity.userAgent).toMatch(/Chrome\/143\.0\.0\.0/);
    expect(svc.sessions()).toHaveLength(1);
    await svc.acquire("agt_1");
    expect(launcher.launches).toHaveLength(1);
    await svc.release("agt_1");
    expect(svc.sessions()).toHaveLength(0);
    expect(launcher.last.closed).toBe(true);
  });

  it("gives each agent a separate profile", async () => {
    known("agt_1", "agt_2");
    make();
    await svc.acquire("agt_1");
    await svc.acquire("agt_2");
    expect(launcher.launches[0]!.userDataDir).not.toBe(launcher.launches[1]!.userDataDir);
  });

  it("explains clearly when no browser is installed", async () => {
    known("agt_1");
    make({ findBrowser: () => undefined });
    await expect(svc.acquire("agt_1")).rejects.toThrow(/no Chrome, Edge or Chromium found/);
  });
});

describe("logins in agent browsers", () => {
  it("injects only permitted logins and only their own sites", async () => {
    vault.list = [
      login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" }),
      login("lg_bank", { allowedAgentIds: ["agt_2"], status: "ok" }),
      login("lg_cms", { allowedAgentIds: ["agt_3"], status: "ok" }),
    ];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon), cookie("ad", ".tracker.example", soon)]);
    await storeSession("lg_bank", [cookie("bank", ".lg_bank.example", soon)]);
    await storeSession("lg_cms", [cookie("cms", ".lg_cms.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    const result = await svc.applyLogins("agt_1");
    expect(result).toEqual({ applied: ["lg_shop"], missing: [] });
    const jar = launcher.last.cookieJar.map((c) => c.name);
    expect(jar).toEqual(["sid"]);
  });

  it("does nothing when an agent has no logins", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_9"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1"));
    make();
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: [] });
    expect(launcher.last.added).toEqual([]);
    expect(events.seen.filter((e) => e.type.startsWith("login."))).toEqual([]);
  });

  it("gives an agent the registry does not know no computer and no logins at all", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_ghost"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    make();
    await expect(svc.applyLogins("agt_ghost")).rejects.toMatchObject({ status: 404, code: "unknown-agent" });
    await expect(svc.acquire("agt_ghost")).rejects.toMatchObject({ status: 404 });
    expect(launcher.launches).toHaveLength(0);
    expect(svc.sessions()).toEqual([]);
  });

  it("uses a login when either side grants it: the login lists the agent, or the agent lists the login", async () => {
    vault.list = [
      login("lg_by_login", { allowedAgentIds: ["agt_1"], status: "ok" }),
      login("lg_by_agent", { allowedAgentIds: [], status: "ok" }),
      login("lg_neither", { allowedAgentIds: ["agt_2"], status: "ok" }),
    ];
    await storeSession("lg_by_login", [cookie("a", ".lg_by_login.example", soon)]);
    await storeSession("lg_by_agent", [cookie("b", ".lg_by_agent.example", soon)]);
    await storeSession("lg_neither", [cookie("c", ".lg_neither.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_by_agent"] }));
    make();
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: ["lg_by_login", "lg_by_agent"], missing: [] });
    expect(launcher.last.cookieJar.map((c) => c.name)).toEqual(["a", "b"]);
  });

  it("reports logins without a usable session as missing", async () => {
    vault.list = [
      login("lg_new", { allowedAgentIds: ["agt_1"] }),
      login("lg_old", { allowedAgentIds: ["agt_1"], status: "expired" }),
    ];
    await storeSession("lg_old", [cookie("sid", ".lg_old.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_new", "lg_old"] }));
    make();
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: ["lg_new", "lg_old"] });
  });

  it("removes a login's cookies from the profile once the agent may no longer use it", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.applyLogins("agt_1");
    expect(launcher.last.cookieJar).toHaveLength(1);
    vault.list = [login("lg_shop", { allowedAgentIds: [], status: "ok" })];
    agents.set("agt_1", agent("agt_1", { logins: [] }));
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: [] });
    expect(launcher.last.cookieJar).toHaveLength(0);
  });

  it("takes a session out of the profile when its login is deleted from the vault", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.applyLogins("agt_1");
    expect(launcher.last.cookieJar).toHaveLength(1);
    vault.list = [];
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: [] });
    expect(launcher.last.cookieJar).toHaveLength(0);
  });

  it("skips a login without sites: it never carries cookies and the station refuses it", async () => {
    vault.list = [login("lg_blank", { allowedAgentIds: ["agt_1"], status: "ok", sites: [] })];
    await storeSession("lg_blank", [cookie("sid", ".lg_shop.example", soon), cookie("bank", ".lg_bank.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_blank"] }));
    make();
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: [] });
    expect(launcher.last.cookieJar).toEqual([]);
    await expect(svc.startLoginStation("lg_blank")).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no sites/) });
  });

  it("lends an exclusive login to one agent at a time", async () => {
    vault.list = [login("lg_one", { allowedAgentIds: ["agt_1", "agt_2"], status: "ok", concurrency: "exclusive" })];
    await storeSession("lg_one", [cookie("sid", ".lg_one.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_one"] }));
    agents.set("agt_2", agent("agt_2", { logins: ["lg_one"] }));
    make();
    expect((await svc.applyLogins("agt_1")).applied).toEqual(["lg_one"]);
    expect(await svc.applyLogins("agt_2")).toEqual({ applied: [], missing: ["lg_one"] });
    expect(launcher.contexts[1]!.cookieJar).toHaveLength(0);
    await svc.release("agt_1");
    expect((await svc.applyLogins("agt_2")).applied).toEqual(["lg_one"]);
  });

  it("re-injects sessions when a browser restarts, so a profile never looks signed out", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.acquire("agt_1");
    launcher.last.crash();
    await tick();
    await svc.acquire("agt_1");
    expect(launcher.contexts).toHaveLength(2);
    expect(launcher.last.cookieJar.map((c) => c.name)).toEqual(["sid"]);
  });

  it("writes a refreshed session back to the vault when the agent is done", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.acquire("agt_1");
    await launcher.last.addCookies([cookie("sid", ".lg_shop.example", soon + 86400, "refreshed")]);
    const before = vault.setCalls;
    await svc.release("agt_1");
    expect(vault.setCalls).toBe(before + 1);
    expect(vault.secrets.get("lg_shop")!["storageState"]).toContain("refreshed");
    expect(vault.secrets.get("lg_shop")!["source"]).toBe("agent:agt_1");
  });

  it("never writes a logged-out session back", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.acquire("agt_1");
    await launcher.last.clearCookies({ domain: ".lg_shop.example" });
    const before = vault.setCalls;
    await svc.release("agt_1");
    expect(vault.setCalls).toBe(before);
  });
});

describe("login station", () => {
  it("opens a headed browser with the agents' identity and saves the session the user made", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], sites: ["https://lg_shop.example/login"] })];
    known("agt_1");
    make();
    await svc.acquire("agt_1");
    const { viewUrl } = await svc.startLoginStation("lg_shop");
    expect(viewUrl).toBe("/api/v1/logins/lg_shop/station/live");
    const station = launcher.last;
    expect(station.opts.headless).toBe(false);
    expect(station.opts.identity).toEqual(launcher.contexts[0]!.opts.identity);
    await tick();
    expect(station.pagesList[0]!.log).toContain("goto https://lg_shop.example/login");
    expect(await svc.startLoginStation("lg_shop")).toEqual({ viewUrl });
    expect(launcher.contexts).toHaveLength(2);

    await station.addCookies([cookie("sid", ".lg_shop.example", soon)]);
    const result = await svc.finishLoginStation("lg_shop");
    expect(result).toEqual({ saved: true, status: "ok" });
    expect(JSON.parse(vault.secrets.get("lg_shop")!["storageState"]!).cookies).toHaveLength(1);
    expect(vault.list[0]!.status).toBe("ok");
    expect(loginEvents()).toEqual([{ loginId: "lg_shop", status: "ok" }]);
    expect(station.closed).toBe(true);
    expect(existsSync(station.opts.userDataDir)).toBe(false);
    expect(stationEvents()).toEqual([
      { loginId: "lg_shop", state: "open", viewUrl: "/api/v1/logins/lg_shop/station/live" },
      { loginId: "lg_shop", state: "saved", status: "ok" },
    ]);
  });

  it("saves when the user simply closes the station window", async () => {
    vault.list = [login("lg_shop")];
    make();
    await svc.startLoginStation("lg_shop");
    const station = launcher.last;
    await station.addCookies([cookie("sid", ".lg_shop.example", soon)]);
    station.pagesList[0]!.emit("load");
    await tick();
    station.crash();
    for (let i = 0; i < 5 && !vault.secrets.has("lg_shop"); i++) await tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(vault.secrets.has("lg_shop")).toBe(true);
    expect(vault.list[0]!.status).toBe("ok");
  });

  it("saves nothing when the user did not log in or cancels", async () => {
    vault.list = [login("lg_shop")];
    make();
    await svc.startLoginStation("lg_shop");
    expect(await svc.finishLoginStation("lg_shop")).toEqual({ saved: false, status: "needs-login" });
    await svc.startLoginStation("lg_shop");
    await launcher.last.addCookies([cookie("sid", ".lg_shop.example", soon)]);
    await svc.cancelLoginStation("lg_shop");
    expect(vault.setCalls).toBe(0);
    expect(loginEvents()).toEqual([]);
    expect(stationEvents().map((e) => (e as { state: string }).state)).toEqual(["open", "failed", "open", "cancelled"]);
  });

  it("reports a station that could not open", async () => {
    vault.list = [login("lg_shop")];
    make();
    launcher.failNext = 1;
    await expect(svc.startLoginStation("lg_shop")).rejects.toThrow(/profile in use/);
    expect(stationEvents()).toEqual([{ loginId: "lg_shop", state: "failed", status: "needs-login" }]);
    expect(await svc.startLoginStation("lg_shop")).toEqual({ viewUrl: "/api/v1/logins/lg_shop/station/live" });
    await svc.cancelLoginStation("lg_shop");
  });

  it("streams the station only while it is open", async () => {
    vault.list = [login("lg_shop")];
    make();
    expect(() => svc.stationScreencast("lg_shop")).toThrow(expect.objectContaining({ status: 404 }));
    await svc.startLoginStation("lg_shop");
    const frames = svc.stationScreencast("lg_shop")[Symbol.asyncIterator]();
    await tick();
    launcher.last.pagesList[0]!.frame(1);
    expect((await frames.next()).value).toMatchObject({ mime: "image/jpeg" });
    await svc.cancelLoginStation("lg_shop");
    expect((await frames.next()).done).toBe(true);
  });

  it("opens one station when it is asked for twice at once", async () => {
    vault.list = [login("lg_shop")];
    make();
    const [a, b] = await Promise.all([svc.startLoginStation("lg_shop"), svc.startLoginStation("lg_shop")]);
    expect(a).toEqual(b);
    expect(launcher.contexts).toHaveLength(1);
    await svc.cancelLoginStation("lg_shop");
  });

  it("refuses OAuth and API-key logins", async () => {
    vault.list = [login("lg_gsc", { kind: "oauth" })];
    make();
    await expect(svc.startLoginStation("lg_gsc")).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/OAuth\/API/) });
    await expect(svc.startLoginStation("lg_none")).rejects.toMatchObject({ status: 404, code: "unknown-login" });
  });

  it("is the only writer while open: an agent's refresh is not written meanwhile", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop"] }));
    make();
    await svc.acquire("agt_1");
    const agentCtx = launcher.last;
    await svc.startLoginStation("lg_shop");
    await agentCtx.addCookies([cookie("sid", ".lg_shop.example", soon + 999, "agent-refresh")]);
    const before = vault.setCalls;
    await svc.release("agt_1");
    expect(vault.setCalls).toBe(before);
    expect(launcher.last.added[0]!.map((c) => c.value)).toEqual(["sid-v"]);
    await svc.cancelLoginStation("lg_shop");
  });
});

describe("session check", () => {
  it("marks expired sessions once and stays quiet when nothing changed", async () => {
    vault.list = [
      login("lg_old", { status: "ok" }),
      login("lg_fine", { status: "ok" }),
      login("lg_key", { kind: "api-key", status: "ok" }),
    ];
    await storeSession("lg_old", [cookie("sid", ".lg_old.example", Math.floor(Date.now() / 1000) - 10)]);
    await storeSession("lg_fine", [cookie("sid", ".lg_fine.example", soon)]);
    make();
    const first = await svc.checkLogins();
    expect(first).toEqual([
      { loginId: "lg_old", status: "expired", changed: true },
      { loginId: "lg_fine", status: "ok", changed: false },
    ]);
    expect(loginEvents()).toEqual([{ loginId: "lg_old", status: "expired" }]);
    await svc.checkLogins();
    expect(loginEvents()).toHaveLength(1);
    expect(vault.list.find((l) => l.id === "lg_old")!.lastCheckedAt).toBeDefined();
    expect(launcher.launches).toHaveLength(0);
  });

  it("re-checks a login when an agent lands on its login page", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    const a = agent("agt_1", { logins: ["lg_shop"] });
    agents.set("agt_1", a);
    make({ config: { liveSessionCheck: true } });
    const navigate = svc.tools().find((t) => t.descriptor.id === "browser_navigate")!;
    await svc.acquire("agt_1");
    launcher.last.pagesList[0]!.redirectTo = "https://lg_shop.example/account/login";
    launcher.onContext = (c) => { c.pagesList[0]!.redirectTo = "https://lg_shop.example/account/login"; };
    await navigate.handler({ url: "https://lg_shop.example/orders" }, ctxFor(a));
    for (let i = 0; i < 20 && launcher.contexts.length < 2; i++) await tick();
    expect(launcher.contexts).toHaveLength(2);
    for (let i = 0; i < 20 && vault.list[0]!.status === "ok"; i++) await tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(loginEvents()).toEqual([{ loginId: "lg_shop", status: "expired" }]);
  });

  it("leaves a suspected logout alone when the live check is off (the default)", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    const a = agent("agt_1", { logins: ["lg_shop"] });
    agents.set("agt_1", a);
    make();
    const navigate = svc.tools().find((t) => t.descriptor.id === "browser_navigate")!;
    await svc.acquire("agt_1");
    launcher.last.pagesList[0]!.redirectTo = "https://lg_shop.example/account/login";
    await navigate.handler({ url: "https://lg_shop.example/orders" }, ctxFor(a));
    for (let i = 0; i < 10; i++) await tick();
    expect(launcher.contexts).toHaveLength(1);
    expect(loginEvents()).toEqual([]);
  });
});

describe("session check with a configured check page", () => {
  it("is checked live on its checkUrl and trusts the logged-in selector over the heuristic", async () => {
    vault.list = [
      login("lg_shop", { status: "ok", checkUrl: "https://lg_shop.example/account", loggedInSelector: "#account-menu" }),
      login("lg_gone", { status: "ok", checkUrl: "https://lg_gone.example/account", loggedInSelector: "#account-menu" }),
    ];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    await storeSession("lg_gone", [cookie("sid", ".lg_gone.example", soon)]);
    launcher.onContext = (c, opts) => {
      if (opts.userDataDir.includes("lg_shop")) c.pagesList[0]!.visible = ["#account-menu"];
    };
    make();
    const results = await svc.checkLogins();
    expect(results).toEqual([
      { loginId: "lg_shop", status: "ok", changed: false },
      { loginId: "lg_gone", status: "expired", changed: true },
    ]);
    expect(launcher.contexts.map((c) => c.pagesList[0]!.log[0])).toEqual(["goto https://lg_shop.example/account", "goto https://lg_gone.example/account"]);
    expect(launcher.contexts.every((c) => c.closed)).toBe(true);
    expect(loginEvents()).toEqual([{ loginId: "lg_gone", status: "expired" }]);
  });

  it("ignores a checkUrl outside the login's sites and keeps the status when the check itself fails", async () => {
    vault.list = [login("lg_shop", { status: "ok", checkUrl: "https://evil.example/", loggedInSelector: "!bad selector" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    make();
    expect(await svc.checkLogins()).toEqual([{ loginId: "lg_shop", status: "ok", changed: false }]);
    expect(launcher.last.pagesList[0]!.log[0]).toBe("goto https://lg_shop.example");
    expect(loginEvents()).toEqual([]);
  });

  it("runs as the daily system job and says nothing when nothing changed", async () => {
    const handlers = new Map<string, JobHandler>();
    vault.list = [login("lg_fine", { label: "Shop", status: "ok" }), login("lg_old", { label: "Bank", status: "ok" })];
    await storeSession("lg_fine", [cookie("sid", ".lg_fine.example", soon)]);
    await storeSession("lg_old", [cookie("sid", ".lg_old.example", Math.floor(Date.now() / 1000) - 10)]);
    make({ scheduler: { registerHandler: (kind, h) => { handlers.set(kind, h); } } });
    const handler = handlers.get(JOB_KIND.loginsCheck)!;
    const ctl: JobControl = { heartbeat: () => {}, signal: new AbortController().signal, wait: () => { throw new Error("no"); }, checkpoint: () => {} };
    const job = {} as Job;
    expect(await handler(job, ctl)).toEqual({ nothing: false, important: false, needsYou: true, summary: "Log opnieuw in via het inlogstation: Bank" });
    expect(await handler(job, ctl)).toEqual({ nothing: true, important: false, needsYou: false });
  });
});

describe("live view and session events", () => {
  it("streams an agent's browser for a known agent only, ends on abort, and never starts it", async () => {
    known("agt_1");
    make();
    expect(() => svc.screencast("agt_ghost")).toThrow(expect.objectContaining({ status: 404, code: "unknown-agent" }));
    const ac = new AbortController();
    const frames = svc.screencast("agt_1", ac.signal)[Symbol.asyncIterator]();
    await tick();
    expect(launcher.launches).toHaveLength(0);
    await svc.acquire("agt_1");
    await tick();
    launcher.last.pagesList[0]!.frame(1);
    expect((await frames.next()).value).toMatchObject({ mime: "image/jpeg", width: 1280 });
    ac.abort();
    expect((await frames.next()).done).toBe(true);
    expect(launcher.last.pagesList[0]!.casting).toBe(false);
  });

  it("publishes computer.session on every state change, with the LiveRoutes view URL", async () => {
    known("agt_1");
    make();
    await svc.acquire("agt_1");
    await svc.release("agt_1");
    const sessions = events.seen.filter((e) => e.type === "computer.session").map((e) => e.data as ComputerSession);
    expect(sessions.map((s) => s.state)).toEqual(["starting", "ready", "stopped"]);
    expect(sessions.every((s) => s.agentId === "agt_1" && s.viewUrl === "/api/v1/computers/agt_1/live")).toBe(true);
  });

  it("stamps login checks with the injected clock", async () => {
    vault.list = [login("lg_shop", { status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", -1)]);
    make({ now: () => new Date("2027-01-02T03:04:05.000Z") });
    await svc.checkLogins();
    expect(vault.list[0]!.lastCheckedAt).toBe("2027-01-02T03:04:05.000Z");
  });
});

describe("site policy in the browser", () => {
  it("routes requests only while the agent has allow or block lists", async () => {
    make();
    const open = agent("agt_1");
    const nav = svc.tools().find((t) => t.descriptor.id === "browser_navigate")!;
    await nav.handler({ url: "https://example.org/" }, ctxFor(open));
    expect(launcher.last.routes).toBe(0);
    const limited = agent("agt_1", { sitesBlocked: ["bank.example"] });
    await nav.handler({ url: "https://example.org/" }, ctxFor(limited));
    expect(launcher.last.routes).toBe(1);
    await nav.handler({ url: "https://example.org/" }, ctxFor(open));
    expect(launcher.last.routes).toBe(0);
  });
});
