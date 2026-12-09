import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findBrowser, type DetectEnv } from "../src/browser/detect.ts";
import { buildIdentity, buildUserAgent } from "../src/browser/identity.ts";
import { chromeArgs } from "../src/browser/launcher.ts";
import { LoginLeases, permittedLogins } from "../src/logins/access.ts";
import { filterState, latestExpiry, looksLikeLoginWall, parseSessionSecret, sameSession, staticVerdict } from "../src/logins/session.ts";
import { agentDirs, resolveInside, safeName } from "../src/util/paths.ts";
import { checkSite, cookieDomainMatches, hostMatches, siteHost } from "../src/util/sites.ts";
import { KeyedMutex, LatestQueue } from "../src/util/sync.ts";
import { agent, cookie, login, tempHome } from "./fakes.ts";

describe("site rules", () => {
  it("normalises sites and matches subdomains", () => {
    expect(siteHost("https://App.Example.com/login")).toBe("app.example.com");
    expect(siteHost("*.example.com")).toBe("example.com");
    expect(siteHost("example.com:8443/x")).toBe("example.com");
    expect(hostMatches("shop.example.com", "example.com")).toBe(true);
    expect(hostMatches("badexample.com", "example.com")).toBe(false);
  });

  it("matches cookie domains in both directions", () => {
    expect(cookieDomainMatches(".example.com", ["app.example.com"])).toBe(true);
    expect(cookieDomainMatches("app.example.com", ["example.com"])).toBe(true);
    expect(cookieDomainMatches(".other.com", ["example.com"])).toBe(false);
  });

  it("enforces the agent's site policy: blocked wins, allow list is exhaustive, only http(s)", () => {
    const access = { sitesAllowed: ["example.com"], sitesBlocked: ["bank.example.com"] };
    expect(checkSite("https://www.example.com/a", access).ok).toBe(true);
    expect(checkSite("https://bank.example.com/", access).ok).toBe(false);
    expect(checkSite("https://elsewhere.org/", access).ok).toBe(false);
    expect(checkSite("file:///C:/Windows/win.ini", undefined).ok).toBe(false);
    expect(checkSite("chrome://settings", undefined).ok).toBe(false);
    expect(checkSite("https://anything.org", { sitesAllowed: [], sitesBlocked: [] }).ok).toBe(true);
  });
});

describe("stored sessions", () => {
  const now = Math.floor(Date.now() / 1000);
  const state = {
    cookies: [cookie("sid", ".shop.example", now + 100), cookie("other", ".tracker.example", now + 100)],
    origins: [{ origin: "https://shop.example", localStorage: [{ name: "token", value: "x" }] }, { origin: "https://tracker.example", localStorage: [{ name: "a", value: "b" }] }],
  };

  it("keeps only the login's own sites", () => {
    const f = filterState(state, ["shop.example"]);
    expect(f.cookies.map((c) => c.name)).toEqual(["sid"]);
    expect(f.origins.map((o) => o.origin)).toEqual(["https://shop.example"]);
  });

  it("judges sessions without network", () => {
    expect(staticVerdict(undefined, ["shop.example"], now)).toBe("needs-login");
    expect(staticVerdict(state, ["nothing.example"], now)).toBe("needs-login");
    expect(staticVerdict(state, ["shop.example"], now)).toBe("ok");
    expect(staticVerdict({ cookies: [cookie("sid", ".shop.example", now - 5)], origins: [] }, ["shop.example"], now)).toBe("expired");
    expect(staticVerdict({ cookies: [cookie("sid", ".shop.example", -1)], origins: [] }, ["shop.example"], now)).toBe("ok");
  });

  it("compares sessions and expiry", () => {
    const refreshed = { cookies: [cookie("sid", ".shop.example", now + 9999, "new")], origins: [] };
    expect(sameSession(state, state, ["shop.example"])).toBe(true);
    expect(sameSession(state, refreshed, ["shop.example"])).toBe(false);
    expect(latestExpiry(refreshed, ["shop.example"], now)).toBeGreaterThan(latestExpiry(state, ["shop.example"], now));
  });

  it("parses the vault secret defensively", () => {
    expect(parseSessionSecret(undefined)).toBeUndefined();
    expect(parseSessionSecret({ storageState: "{broken" })).toBeUndefined();
    expect(parseSessionSecret({ storageState: JSON.stringify(state) })?.cookies).toHaveLength(2);
  });

  it("recognises login walls", () => {
    expect(looksLikeLoginWall("https://shop.example/account/login?next=/", false)).toBe(true);
    expect(looksLikeLoginWall("https://shop.example/wp-login.php", false)).toBe(true);
    expect(looksLikeLoginWall("https://shop.example/signin", false)).toBe(true);
    expect(looksLikeLoginWall("https://shop.example/dashboard", false)).toBe(false);
    expect(looksLikeLoginWall("https://shop.example/blog/logging-tips", false)).toBe(false);
    expect(looksLikeLoginWall("https://shop.example/", true)).toBe(true);
  });
});

describe("login permissions and leases", () => {
  it("follows loginUsableBy: the login lists the agent OR the agent lists the login; browser sessions with sites only", () => {
    const logins = [
      login("lg_a", { allowedAgentIds: ["agt_1"] }),
      login("lg_b", { allowedAgentIds: ["agt_2"] }),
      login("lg_c", { allowedAgentIds: ["agt_1"], kind: "oauth" }),
      login("lg_d", { allowedAgentIds: [] }),
      login("lg_e", { allowedAgentIds: ["agt_1"], sites: [] }),
    ];
    expect(permittedLogins(logins, "agt_1", agent("agt_1", { logins: ["lg_b"] })).map((l) => l.id)).toEqual(["lg_a", "lg_b"]);
    expect(permittedLogins(logins, "agt_1", agent("agt_1", { logins: [] })).map((l) => l.id)).toEqual(["lg_a"]);
    expect(permittedLogins(logins, "agt_2", agent("agt_2", { logins: ["lg_d"] })).map((l) => l.id)).toEqual(["lg_b", "lg_d"]);
    expect(permittedLogins(logins, "agt_3", agent("agt_3"))).toEqual([]);
    expect(permittedLogins(logins, "agt_1").map((l) => l.id)).toEqual(["lg_a"]);
  });

  it("lends exclusive and limited logins one agent at a time", () => {
    const leases = new LoginLeases();
    const ex = login("x", { concurrency: "exclusive" });
    const two = login("y", { concurrency: { max: 2 } });
    expect(leases.tryLease(ex, "a")).toBe(true);
    expect(leases.tryLease(ex, "a")).toBe(true);
    expect(leases.tryLease(ex, "b")).toBe(false);
    expect(leases.tryLease(two, "a")).toBe(true);
    expect(leases.tryLease(two, "b")).toBe(true);
    expect(leases.tryLease(two, "c")).toBe(false);
    expect(leases.releaseAll("a").sort()).toEqual(["x", "y"]);
    expect(leases.tryLease(ex, "b")).toBe(true);
    expect(leases.tryLease(login("p"), "z")).toBe(true);
  });
});

describe("workspace paths", () => {
  let home: ReturnType<typeof tempHome>;
  afterEach(() => home?.cleanup());

  it("keeps readable ids and hashes anything else", () => {
    expect(safeName("agt_abc-1")).toBe("agt_abc-1");
    expect(safeName("../../evil")).toMatch(/^h_[0-9a-f]{24}$/);
    const dirs = agentDirs("C:/home", "agt_1");
    expect(dirs.profile).toBe(join("C:/home", "agt_1", "profile"));
  });

  it("never resolves outside the workspace, also not through a junction", () => {
    home = tempHome();
    const ws = join(home.dir, "ws");
    const outside = join(home.dir, "outside");
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "x");
    expect(resolveInside(ws, "notes/a.txt")).toBe(join(ws, "notes", "a.txt"));
    expect(() => resolveInside(ws, "../outside/secret.txt")).toThrow(/outside/);
    expect(() => resolveInside(ws, join(outside, "secret.txt"))).toThrow(/outside/);
    expect(() => resolveInside(ws, "")).toThrow();
    symlinkSync(outside, join(ws, "link"), "junction");
    expect(() => resolveInside(ws, "link/secret.txt")).toThrow(/outside/);
    expect(() => resolveInside(ws, "link/new.txt")).toThrow(/outside/);
  });
});

describe("browser detection and identity", () => {
  const env = (files: string[], over: Partial<DetectEnv> = {}): DetectEnv => ({
    platform: "win32",
    env: { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86", LOCALAPPDATA: "C:\\LAD" },
    home: "C:\\Users\\u",
    exists: (p) => files.includes(p),
    list: (dir) => (dir === join("C:\\LAD", "ms-playwright") ? ["chromium-1100", "chromium-1200", "ffmpeg-1"] : []),
    ...over,
  });

  it("prefers the configured path, then Chrome, then Edge, then downloaded Chromium", () => {
    const chrome = join("C:\\PF", "Google", "Chrome", "Application", "chrome.exe");
    const edge = join("C:\\PF86", "Microsoft", "Edge", "Application", "msedge.exe");
    const pw = join("C:\\LAD", "ms-playwright", "chromium-1200", "chrome-win64", "chrome.exe");
    expect(findBrowser(env([chrome, edge]))?.executablePath).toBe(chrome);
    expect(findBrowser(env([edge]))).toMatchObject({ product: "msedge", source: "installed" });
    expect(findBrowser(env([pw]))).toMatchObject({ product: "chromium", source: "downloaded", executablePath: pw });
    expect(findBrowser(env([]))).toBeUndefined();
    expect(findBrowser(env(["D:\\b\\chrome.exe", chrome], { override: "D:\\b\\chrome.exe" }))?.source).toBe("configured");
    expect(findBrowser(env([chrome], { override: "D:\\missing\\chrome.exe" }))?.executablePath).toBe(chrome);
    expect(findBrowser(env([chrome, "D:\\b\\chrome.exe"], { env: { ProgramFiles: "C:\\PF", TEAMBOT_BROWSER_PATH: "D:\\b\\chrome.exe" } }))?.source).toBe("installed");
  });

  it("builds a headed-Chrome identity shared by agents and the station", () => {
    const ua = buildUserAgent("chrome", "143.0.7499.40", "win32");
    expect(ua).toBe("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36");
    expect(ua).not.toMatch(/Headless/);
    expect(buildUserAgent("msedge", "143.1", "win32")).toMatch(/ Edg\/143\.0\.0\.0$/);
    const id = buildIdentity({ product: "chrome", version: "143", locale: "nl-NL", timezoneId: "Europe/Amsterdam" });
    expect(id).toMatchObject({ locale: "nl-NL", timezoneId: "Europe/Amsterdam" });
  });

  it("hides automation flags and binds DevTools to loopback", () => {
    const args = chromeArgs({ exposeCdp: true, identity: buildIdentity({ product: "chrome", version: "143", locale: "nl-NL" }) });
    expect(args).toContain("--disable-blink-features=AutomationControlled");
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args).toContain("--lang=nl-NL");
    expect(chromeArgs({ exposeCdp: false, identity: buildIdentity({ product: "chrome", version: "1" }) }).some((a) => a.startsWith("--remote-debugging"))).toBe(false);
  });
});

describe("sync primitives", () => {
  it("queues lock waiters in order and drops aborted ones", async () => {
    const m = new KeyedMutex();
    expect(m.tryLock("k", "a")).toBe(true);
    const order: string[] = [];
    const ac = new AbortController();
    const b = m.lock("k", "b").then(() => order.push("b"));
    const c = m.lock("k", "c", ac.signal).catch(() => order.push("c-aborted"));
    const d = m.lock("k", "d").then(() => order.push("d"));
    ac.abort();
    await c;
    expect(m.waiting("k")).toEqual(["b", "d"]);
    m.unlock("k", "a");
    await b;
    expect(m.unlock("k", "a")).toBe(false);
    m.unlock("k", "b");
    await d;
    expect(order).toEqual(["c-aborted", "b", "d"]);
    expect(m.holder("k")).toBe("d");
  });

  it("keeps only the newest frames for a slow viewer", async () => {
    let closed = false;
    const q = new LatestQueue<number>(2, () => { closed = true; });
    for (let i = 1; i <= 5; i++) q.push(i);
    const it = q[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe(4);
    expect((await it.next()).value).toBe(5);
    const pending = it.next();
    q.push(6);
    expect((await pending).value).toBe(6);
    await it.return?.();
    expect(closed).toBe(true);
    expect((await it.next()).done).toBe(true);
  });
});
