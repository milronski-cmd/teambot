import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBrowser } from "../src/browser/detect.ts";
import { createPlaywrightLauncher } from "../src/browser/launcher.ts";
import { createComputerService } from "../src/service.ts";
import type { ComputerServiceExt } from "../src/types.ts";
import { agent, cookie, ctxFor, eventBus, FakeVault, login, tempHome } from "./fakes.ts";

/**
 * The one test that starts a real browser (installed Chrome/Edge/Chromium, headless), against a
 * page served on loopback. Skips when no browser is installed or TEAMBOT_SKIP_BROWSER_SMOKE is set.
 * All non-loopback traffic goes to a dead proxy, so nothing (also not Chrome's own services) reaches the network.
 */
const OFFLINE = ["--proxy-server=http://127.0.0.1:9"];
const browser = process.env["TEAMBOT_SKIP_BROWSER_SMOKE"] ? undefined : findBrowser();

describe.skipIf(!browser)("real browser smoke test", () => {
  let server: Server;
  let base: string;
  let home: ReturnType<typeof tempHome>;
  let svc: ComputerServiceExt;
  const vault = new FakeVault();
  const userAgents: string[] = [];
  const brands: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      userAgents.push(req.headers["user-agent"] ?? "");
      if (req.headers["sec-ch-ua"]) brands.push(String(req.headers["sec-ch-ua"]));
      res.setHeader("content-type", "text/html");
      if (req.url?.startsWith("/done")) return res.end(`<title>Done</title><p>cookie=${req.headers.cookie ?? ""}</p>`);
      res.end(`<title>Form</title><form action="/done"><input aria-label="Name" name="n"><button>Send</button></form>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    home = tempHome();
    vault.list = [login("lg_local", { allowedAgentIds: ["agt_smoke"], status: "ok", sites: ["127.0.0.1"] })];
    await vault.setSecret("lg_local", { storageState: JSON.stringify({ cookies: [cookie("sid", "127.0.0.1", Math.floor(Date.now() / 1000) + 3600, "abc")].map((c) => ({ ...c, secure: false })), origins: [] }) });
    svc = createComputerService({
      events: eventBus().bus,
      vault,
      launcher: createPlaywrightLauncher({ extraArgs: OFFLINE }),
      hostDriver: null,
      idleProbe: null,
      log: () => {},
      config: { home: home.dir, idleMs: 0 },
    });
  });

  afterAll(async () => {
    await svc?.close();
    server?.close();
    home?.cleanup();
  });

  it("browses, reads the accessibility tree, types, clicks and carries the injected login", async () => {
    const a = agent("agt_smoke", { logins: ["lg_local"] });
    const tool = (id: string) => svc.tools().find((t) => t.descriptor.id === id)!;
    const session = await svc.acquire("agt_smoke");
    expect(session.cdpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(await svc.applyLogins("agt_smoke")).toEqual({ applied: ["lg_local"], missing: [] });
    await tool("browser_navigate").handler({ url: base }, ctxFor(a));
    const snap = (await tool("browser_snapshot").handler({}, ctxFor(a))) as { snapshot: string };
    const field = /textbox "Name" \[ref=(\w+)\]/.exec(snap.snapshot)?.[1];
    const button = /button "Send" \[ref=(\w+)\]/.exec(snap.snapshot)?.[1];
    expect(field && button).toBeTruthy();
    await tool("browser_type").handler({ ref: field, text: "TeamBot" }, ctxFor(a));
    await tool("browser_click").handler({ ref: button }, ctxFor(a));
    const text = (await tool("browser_extract").handler({}, ctxFor(a))) as { url: string; text: string };
    expect(text.url).toContain("/done?n=TeamBot");
    expect(text.text).toContain("sid=abc");
    expect(userAgents.every((ua) => ua.includes("Chrome/") && !ua.includes("Headless"))).toBe(true);
    expect(brands.length).toBeGreaterThan(0);
    expect(brands.every((b) => /Chrom|Edge/.test(b) && !b.includes("Headless"))).toBe(true);
    await expect(tool("browser_navigate").handler({ url: "https://teambot-smoke.example/" }, ctxFor(a))).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
    await tool("browser_navigate").handler({ url: base }, ctxFor(a));
    const ac = new AbortController();
    const frames = svc.screencast("agt_smoke", ac.signal)[Symbol.asyncIterator]();
    const frame = await Promise.race([frames.next(), new Promise<undefined>((r) => setTimeout(() => r(undefined), 10_000))]);
    expect(frame?.value?.data.length).toBeGreaterThan(100);
    expect(frame?.value?.mime).toBe("image/jpeg");
    ac.abort();
    expect((await frames.next()).done).toBe(true);
    await svc.release("agt_smoke");
    expect(svc.sessions()).toEqual([]);
  }, 90_000);
});
