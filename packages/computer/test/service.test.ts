import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentDefinition } from "@teambot/contracts";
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
    make();
    await svc.acquire("agt_1");
    await svc.acquire("agt_2");
    expect(launcher.launches[0]!.userDataDir).not.toBe(launcher.launches[1]!.userDataDir);
  });

  it("explains clearly when no browser is installed", async () => {
    make({ findBrowser: () => undefined });
    await expect(svc.acquire("agt_1")).rejects.toThrow(/no Chrome, Edge or Chromium found/);
  });
});

describe("logins in agent browsers", () => {
  it("injects only permitted logins and only their own sites", async () => {
    vault.list = [
      login("lg_shop", { allowedAgentIds: ["agt_1"], status: "ok" }),
      login("lg_bank", { allowedAgentIds: ["agt_2"], status: "ok" }),
      login("lg_cms", { allowedAgentIds: ["agt_1"], status: "ok" }),
    ];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon), cookie("ad", ".tracker.example", soon)]);
    await storeSession("lg_bank", [cookie("bank", ".lg_bank.example", soon)]);
    await storeSession("lg_cms", [cookie("cms", ".lg_cms.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_shop", "lg_bank"] }));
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
    expect(events.seen).toEqual([]);
  });

  it("gives an agent the registry does not know no logins at all", async () => {
    vault.list = [login("lg_shop", { allowedAgentIds: ["agt_ghost"], status: "ok" })];
    await storeSession("lg_shop", [cookie("sid", ".lg_shop.example", soon)]);
    make();
    expect(await svc.applyLogins("agt_ghost")).toEqual({ applied: [], missing: [] });
    expect(launcher.last.cookieJar).toEqual([]);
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

  it("never lets a login without sites carry any cookies", async () => {
    vault.list = [login("lg_blank", { allowedAgentIds: ["agt_1"], status: "ok", sites: [] })];
    await storeSession("lg_blank", [cookie("sid", ".lg_shop.example", soon), cookie("bank", ".lg_bank.example", soon)]);
    agents.set("agt_1", agent("agt_1", { logins: ["lg_blank"] }));
    make();
    expect(await svc.applyLogins("agt_1")).toEqual({ applied: [], missing: ["lg_blank"] });
    expect(launcher.last.cookieJar).toEqual([]);
    await expect(svc.startLoginStation("lg_blank")).rejects.toThrow(/no sites/);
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
    await expect(svc.startLoginStation("lg_gsc")).rejects.toThrow(/OAuth\/API/);
    await expect(svc.startLoginStation("lg_none")).rejects.toThrow(/unknown login/);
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
    await navigate.handler({ url: "https://lg_shop.example/orders" }, ctxFor(a));
    for (let i = 0; i < 20 && launcher.contexts.length < 2; i++) await tick();
    expect(launcher.contexts).toHaveLength(2);
    const checker = launcher.contexts[1]!;
    checker.pagesList[0]!.redirectTo = "https://lg_shop.example/account/login";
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
