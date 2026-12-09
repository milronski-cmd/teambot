import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { TeamBotEvent } from "@teambot/contracts";
import { createDevFakes } from "../src/dev-fakes.ts";
import { requestedLocale } from "../src/i18n.ts";
import { stopAll } from "../src/stop-all.ts";
import { makeApp, type TestApp } from "./helpers.ts";

/** Texts the server writes for the person follow Settings.locale (CONTRACT-DECISIONS section 16). */
const dist = mkdtempSync(join(tmpdir(), "tb-server-locale-"));
writeFileSync(join(dist, "index.html"), "<!doctype html>");
afterAll(() => rmSync(dist, { recursive: true, force: true }));

let open: TestApp | undefined;
afterEach(() => {
  open?.fakes.close();
  open = undefined;
});

const phone = (opts: { network: boolean; locale: "nl" | "en" }) => {
  open = makeApp({ networkAccess: () => opts.network, remoteAddress: () => "192.168.1.30", webDistDir: dist });
  const s = open.fakes.services.settings;
  s.save({ ...s.get(), locale: opts.locale });
  return (path: string, acceptLanguage?: string) =>
    open!.app.request(`http://192.168.1.20:4848${path}`, acceptLanguage ? { headers: { "accept-language": acceptLanguage } } : {});
};

describe("server texts in Settings.locale", () => {
  it("stop-all and its slow scheduler are reported in Settings.locale", async () => {
    const fakes = createDevFakes({ simulate: false });
    try {
      const seen: TeamBotEvent[] = [];
      fakes.services.bus.subscribe((e) => seen.push(e));
      const s = { ...fakes.services, scheduler: { ...fakes.services.scheduler, stop: () => new Promise<void>(() => {}) } };
      const nl = await stopAll(s, "user", { schedulerWaitMs: 10 });
      expect(nl.errors).toEqual([{ target: "scheduler", error: "na 10 ms nog niet gestopt" }]);
      const toast = seen.filter((e) => e.type === "system" && (e.data as { level: string }).level === "warn").at(-1);
      expect((toast?.data as { message: string }).message).toBe("Alles gestopt. Runs gestopt: 1. Taken gepauzeerd: 3. Computers vrijgegeven: 1.");
      fakes.services.settings.save({ ...fakes.services.settings.get(), locale: "en" });
      await stopAll(s, "user", { schedulerWaitMs: 10 });
      const again = seen.filter((e) => e.type === "system").at(-1);
      expect((again?.data as { message: string }).message).toMatch(/^Everything stopped\. Runs stopped: 0\./);
    } finally {
      fakes.close();
    }
  });

  it("picks the device's language when it asks for Dutch or English, in its order of preference", () => {
    expect(requestedLocale("nl-NL,nl;q=0.9,en;q=0.8")).toBe("nl");
    expect(requestedLocale("en-GB")).toBe("en");
    expect(requestedLocale("de-DE,de;q=0.9,en;q=0.5,nl;q=0.7")).toBe("nl");
    expect(requestedLocale("de-DE,fr;q=0.8")).toBeUndefined();
    expect(requestedLocale("nl;q=0")).toBeUndefined();
    expect(requestedLocale(undefined)).toBeUndefined();
  });

  it("the sign-in page before pairing keeps Accept-Language and falls back to Settings.locale", async () => {
    const nlPc = phone({ network: true, locale: "nl" });
    expect(await (await nlPc("/", "de-DE,fr;q=0.8")).text()).toContain('lang="nl"');
    expect(await (await nlPc("/")).text()).toContain('lang="nl"');
    expect(await (await nlPc("/", "en-US")).text()).toContain('lang="en"');
    const enPc = phone({ network: true, locale: "en" });
    expect(await (await enPc("/", "de-DE")).text()).toContain("This dashboard is only for devices paired with TeamBot on this PC");
    expect(await (await enPc("/", "nl-BE")).text()).toContain('lang="nl"');
  });

  it("refusals before pairing are written for the person too", async () => {
    const off = phone({ network: false, locale: "nl" });
    const page = await off("/");
    expect(page.status).toBe(403);
    expect(await page.text()).toBe("Netwerktoegang staat uit op deze pc.");
    const api = await off("/api/v1/agents", "en");
    expect(await api.json()).toEqual({ error: "network-access-off", message: "Network access is off on this PC." });
  });
});
