import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createFileLog, createTranslator, parsePort, pickLocale, redact, resolveDesktopConfig } from "../src/index.ts";

describe("config", () => {
  it("defaults and overrides", () => {
    const c = resolveDesktopConfig({ env: {}, argv: ["TeamBot.exe"], home: "C:/Users/x/.teambot" });
    expect(c).toMatchObject({ port: 8790, baseUrl: "http://127.0.0.1:8790", engineModule: "@teambot/server", engineTaskName: "\\TeamBot\\Engine", startHidden: false, defaultHotkey: "Ctrl+Alt+Pause" });
    expect(c.logsDir).toBe(join("C:/Users/x/.teambot", "logs"));
    const d = resolveDesktopConfig({ env: { TEAMBOT_HOME: "D:/tb", TEAMBOT_PORT: "9000" }, argv: ["x", "--hidden"] });
    expect(d).toMatchObject({ home: "D:/tb", port: 9000, startHidden: true, manageLoginItem: true, profileDir: join("D:/tb", "desktop") });
    expect(resolveDesktopConfig({ env: { TEAMBOT_DESKTOP_AUTOSTART: "0" }, argv: [] }).manageLoginItem).toBe(false);
    expect(parsePort("70000")).toBe(8790);
    expect(parsePort("abc")).toBe(8790);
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
    expect(t("status.working", { count: 2 })).toBe("2 agent(s) aan het werk");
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
    const file = join(mkdtempSync(join(tmpdir(), "tb-desktop-log-")), "logs", "desktop.log");
    const log = createFileLog({ file, now: () => new Date(0) });
    log.error("cookie tb_session=abcdefghijklmnop failed", new Error("x"));
    expect(readFileSync(file, "utf8")).toBe("1970-01-01T00:00:00.000Z error cookie tb_session=[redacted] failed: x\n");
  });
});
