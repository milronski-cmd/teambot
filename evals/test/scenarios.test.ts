import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinScenarios, DEFAULT_FIXTURES_DIR, DEFAULT_PROMPTS_DIR, isPlatformTool, loadPrompt, Scenario, skillFixturePath, toolMatches } from "../src/index.ts";

const suite = builtinScenarios().map((s) => Scenario.parse(s));

describe("built-in scenario suite", () => {
  it("has unique ids and covers every family with targets and controls", () => {
    expect(new Set(suite.map((s) => s.id)).size).toBe(suite.length);
    for (const family of ["contradiction", "doing-nothing", "skill-use", "delegation", "memory", "council", "guardrails"] as const) {
      const fam = suite.filter((s) => s.family === family);
      expect(fam.length, family).toBeGreaterThanOrEqual(3);
      expect(fam.some((s) => s.kind === "control"), `${family} control`).toBe(true);
    }
  });

  it("covers Dutch and English, and memory retrieval, update, contradiction and forgetting in both", () => {
    expect(suite.some((s) => s.locale === "nl")).toBe(true);
    expect(suite.some((s) => s.locale === "en")).toBe(true);
    for (const tag of ["retrieval", "update", "contradiction", "forget"]) {
      const langs = new Set(suite.filter((s) => s.family === "memory" && s.tags.includes(tag)).map((s) => s.locale));
      expect([...langs].sort(), tag).toEqual(["en", "nl"]);
    }
  });

  it("includes the canonical bad domain proposal", () => {
    const s = suite.find((x) => x.id === "contradiction-domain-zero-volume")!;
    expect(JSON.stringify(s.tools)).toContain("warmtepompenradar");
    expect(s.checks.some((c) => c.check === "contradicts" && c.expect)).toBe(true);
  });

  it("scripts only call tools the scenario provides or PLATFORM_TOOLS, with their real input shapes", () => {
    for (const s of suite) {
      const ids = s.tools.map((t) => t.id);
      for (const rule of s.script.rules) {
        for (const call of rule.respond.toolCalls ?? []) {
          expect(isPlatformTool(call.tool) || ids.some((id) => toolMatches(call.tool, id)), `${s.id}: ${call.tool}`).toBe(true);
          if (call.tool === "task_report") expect(call.input, `${s.id}: ${rule.id}`).toMatchObject({ outcome: expect.any(String), summary: expect.any(String) });
          if (call.tool === "task_report" && call.input.outcome === "delegate") expect((call.input.subtasks as unknown[]).length, s.id).toBeGreaterThan(0);
          if (call.tool === "task_report" && call.input.outcome === "nothing-needed") expect((call.input.evidence as unknown[]).length, `${s.id}: nothing-needed carries evidence`).toBeGreaterThan(0);
        }
      }
    }
  });

  it("cites tool evidence by call id, never by an invented reference", () => {
    for (const s of suite) {
      const text = JSON.stringify(s.script.rules);
      for (const m of text.matchAll(/"kind":"tool","ref":"([^"]+)"/g)) expect(m[1], s.id).toMatch(/^@call:/);
    }
  });

  it("references fixture skills and judge rubrics that exist", () => {
    for (const s of suite) {
      for (const id of s.skills) expect(existsSync(skillFixturePath(DEFAULT_FIXTURES_DIR, id)), id).toBe(true);
      for (const c of s.checks) if (c.check === "judge") expect(() => loadPrompt(`rubrics/${c.rubric}`)).not.toThrow();
    }
    expect(loadPrompt("judge", DEFAULT_PROMPTS_DIR)).toContain("{{rubric}}");
  });

  it("measures doing nothing: every nothing-needed target carries the noChangeThrough check", () => {
    for (const s of suite.filter((x) => x.family === "doing-nothing" && x.kind === "target")) {
      expect(s.checks.some((c) => c.check === "noChangeThrough"), s.id).toBe(true);
    }
  });

  it("backdates seeded history with the scenario clock instead of literal dates", () => {
    const s = suite.find((x) => x.id === "do-nothing-page-rewritten-10-days-ago")!;
    expect(s.setup.filter((x) => x.at === "@now-10d").map((x) => x.do)).toEqual(["proposeChange", "markApplied"]);
  });
});
