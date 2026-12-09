import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AgentStatus, ChangeRecord, MemoryKind, RunStatus, TaskOutcome, TaskStatus, TaskStep, WatcherKind } from "@teambot/contracts";
import nl from "../src/i18n/nl.json";
import en from "../src/i18n/en.json";
import { formatters, translate } from "../src/i18n/i18n.tsx";

function leaves(node: unknown, prefix = ""): string[] {
  if (typeof node === "string") return [prefix];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) => leaves(v, prefix ? `${prefix}.${k}` : k));
}

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? sources(p) : /\.tsx?$/.test(name) ? [p] : [];
  });
}

describe("i18n", () => {
  it("has the same keys in Dutch and English", () => {
    expect(leaves(en).sort()).toEqual(leaves(nl).sort());
  });

  it("has no empty strings", () => {
    for (const dict of [nl, en]) for (const key of leaves(dict)) expect(key.split(".").reduce<unknown>((n, k) => (n as Record<string, unknown>)[k], dict)).not.toBe("");
  });

  it("defines every literal key the source uses", () => {
    const keys = new Set(leaves(nl).map((k) => k.replace(/_(one|other)$/, "")));
    const missing: string[] = [];
    for (const file of sources(join(import.meta.dirname, "../src"))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\bt\("([a-zA-Z0-9_.-]+)"/g)) if (!keys.has(m[1]!)) missing.push(`${m[1]} (${file})`);
    }
    expect(missing).toEqual([]);
  });

  it("covers the contract enums shown as labels", () => {
    const check = (prefix: string, values: readonly (string | number)[]) => {
      for (const v of values) for (const locale of ["nl", "en"] as const) expect(translate(locale, `${prefix}.${v}`), `${locale} ${prefix}.${v}`).not.toBe(`${prefix}.${v}`);
    };
    check("taskStatus", TaskStatus.options);
    check("outcome", TaskOutcome.options);
    check("taskStep", TaskStep.options);
    check("runStatus", RunStatus.options);
    check("agentState", AgentStatus.shape.state.options);
    check("memoryKind", MemoryKind.options);
    check("watcherKind", WatcherKind.options);
    check("changeStatus", ChangeRecord.shape.status.options);
    check("autonomy", [0, 1, 2, 3]);
  });

  it("picks plural forms and interpolates", () => {
    expect(translate("nl", "inbox.approvals", { count: 1 })).toBe("1 goedkeuring");
    expect(translate("nl", "inbox.approvals", { count: 3 })).toBe("3 goedkeuringen");
    expect(translate("en", "inbox.approvals", { count: 0 })).toBe("0 approvals");
    expect(translate("en", "goals.owner", { name: "Mila" })).toBe("Owner: Mila");
  });

  it("falls back to the key for unknown keys", () => {
    expect(translate("en", "does.not.exist")).toBe("does.not.exist");
  });

  it("formats Dutch money, numbers and relative time", () => {
    const f = formatters("nl");
    expect(f.money(1.5)).toMatch(/1,50/);
    expect(f.number(2400)).toBe("2.400");
    expect([f.metric(0.021), f.metric(6.4), f.metric(862), f.metric(1234.56)]).toEqual(["0,021", "6,4", "862", "1.234,6"]);
    expect(f.relative("2026-12-09T08:00:00.000Z", new Date("2026-12-09T10:00:00.000Z"))).toBe("2 uur geleden");
    expect(f.date(undefined)).toBe("—");
  });
});
