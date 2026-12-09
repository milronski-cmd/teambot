import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_ENGINE_PORT, ENGINE_TASK_NAME } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createFileLog, createTranslator, DEFAULT_STOP_HOTKEY, missingResources, parsePort, pickLocale, redact, resolveDesktopConfig } from "../src/index.ts";
import { manualClock } from "./helpers.ts";
import { tempDirs } from "./temp-dirs.ts";

const logDir = tempDirs("tb-desktop-log-");
const packDir = tempDirs("tb-desktop-pack-");

describe("config", () => {
  it("takes port, task name and hotkey default from contracts", () => {
    const c = resolveDesktopConfig({ env: {}, argv: [], home: "C:/x" });
    expect(c.port).toBe(DEFAULT_ENGINE_PORT);
    expect(c.port).not.toBe(4747);
    expect(c.engineTaskName).toBe(ENGINE_TASK_NAME);
    expect(DEFAULT_STOP_HOTKEY).toBe("Ctrl+Alt+Pause");
  });

  it("defaults and overrides", () => {
    const c = resolveDesktopConfig({ env: {}, argv: ["TeamBot.exe"], home: "C:/Users/x/.teambot" });
    expect(c).toMatchObject({ port: 4848, baseUrl: "http://127.0.0.1:4848", engineModule: "@teambot/server", engineTaskName: "\\TeamBot\\Engine", startHidden: false, defaultHotkey: "Ctrl+Alt+Pause" });
    expect(c.logsDir).toBe(join("C:/Users/x/.teambot", "logs"));
    const d = resolveDesktopConfig({ env: { TEAMBOT_HOME: "D:/tb", TEAMBOT_PORT: "9000" }, argv: ["x", "--hidden"] });
    expect(d).toMatchObject({ home: "D:/tb", port: 9000, startHidden: true, manageLoginItem: true, profileDir: join("D:/tb", "desktop") });
    expect(resolveDesktopConfig({ env: { TEAMBOT_DESKTOP_AUTOSTART: "0" }, argv: [] }).manageLoginItem).toBe(false);
    expect(parsePort("70000")).toBe(4848);
    expect(parsePort("abc")).toBe(4848);
  });
});

describe("i18n", () => {
  it("nl and en have the same keys and every placeholder survives", () => {
    const dir = new URL("../i18n/", import.meta.url);
    const nl = JSON.parse(readFileSync(new URL("nl.json", dir), "utf8")) as Record<string, string>;
    const en = JSON.parse(readFileSync(new URL("en.json", dir), "utf8")) as Record<string, string>;
    expect(Object.keys(nl).sort()).toEqual(Object.keys(en).sort());
    const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const k of Object.keys(nl)) expect(vars(nl[k]!), k).toEqual(vars(en[k]!));
  });

  it("translates with variables and falls back to English, then the key", () => {
    const t = createTranslator({ locale: "nl" });
    expect(t("status.working", { count: 2 })).toBe("2 agents aan het werk");
    expect(t("status.working", { count: 1 })).toBe("1 agent aan het werk");
    expect(t("missing.key")).toBe("missing.key");
    const partial = createTranslator({ locale: "nl", read: (p) => (p.endsWith("nl.json") ? "{}" : JSON.stringify({ "a.b": "English" })) });
    expect(partial("a.b")).toBe("English");
    expect(pickLocale("nl-NL")).toBe("nl");
    expect(pickLocale("de-DE")).toBe("en");
  });
});

describe("log", () => {
  it("never writes the session token", () => {
    expect(redact("Authorization: Bearer abcdefghijklmnop")).toBe("Authorization: Bearer [redacted]");
    expect(redact("GET /api/v1/events?access_token=abcdefghijkl")).toBe("GET /api/v1/events?access_token=[redacted]");
    expect(redact('{"token":"abcdefghijklmnop"}')).toBe('{"token":"[redacted]"}');
  });

  const tempLog = () => join(logDir(), "logs", "desktop.log");

  it("writes in batches: nothing per chunk, one append per flush, tokens redacted across chunks", async () => {
    const file = tempLog();
    const clock = manualClock();
    const log = createFileLog({ file, now: () => new Date(0), setTimer: clock.setTimer });
    log.error("cookie tb_session=abcdefghijklmnop failed", new Error("x"));
    for (let i = 0; i < 200; i++) log.raw(`token chunk ${i}\n`);
    log.raw("Authorization: Bearer abcd");
    log.raw("efghijklmnop\n");
    expect(existsSync(file)).toBe(false);
    expect(clock.pending()).toBe(1);
    clock.advance(250);
    await log.flush();
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("1970-01-01T00:00:00.000Z error cookie tb_session=[redacted] failed: x\n")).toBe(true);
    expect(text).toContain("token chunk 199\n");
    expect(text).toContain("Authorization: Bearer [redacted]\n");
    expect(text).not.toContain("abcdefghijklmnop");
  });

  it("rotates by tracked size and drops the oldest output of a flood instead of growing memory", async () => {
    const file = tempLog();
    const log = createFileLog({ file, maxBytes: 100, maxPendingBytes: 50, now: () => new Date(0), setTimer: () => 0 });
    for (let i = 0; i < 10; i++) log.raw(`line-${i}-xxxxxxxxxx\n`);
    await log.flush();
    const first = readFileSync(file, "utf8");
    expect(first).toContain("bytes of log output dropped");
    expect(first).toContain("line-9-");
    expect(first).not.toContain("line-0-");
    log.raw("y".repeat(90) + "\n");
    await log.flush();
    expect(readFileSync(`${file}.1`, "utf8")).toBe(first);
    expect(readFileSync(file, "utf8")).toBe("y".repeat(90) + "\n");
  });

  it("flushSync writes what is left at process exit", () => {
    const file = tempLog();
    const log = createFileLog({ file, now: () => new Date(0), setTimer: () => 0 });
    log.info("bye");
    log.flushSync();
    expect(readFileSync(file, "utf8")).toBe("1970-01-01T00:00:00.000Z info bye\n");
  });
});

describe("packaging", () => {
  it("names what the installer would miss (web build, prompts, templates, skills)", () => {
    const root = packDir();
    expect(missingResources(root)).toEqual(["apps/web/dist/index.html", "prompts", "templates", "skills"]);
    for (const d of ["apps/web/dist", "prompts", "templates", "skills"]) {
      const dir = join(root, ...d.split("/"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, d === "apps/web/dist" ? "index.html" : "x.md"), "x");
    }
    expect(missingResources(root)).toEqual([]);
  });

  it("the repo has the resources the installer carries (apart from the web build)", () => {
    const repo = join(import.meta.dirname, "..", "..", "..");
    expect(missingResources(repo).filter((m) => !m.startsWith("apps/web/dist"))).toEqual([]);
  });
});
