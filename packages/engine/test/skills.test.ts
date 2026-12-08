import { describe, expect, it } from "vitest";
import type { GenerateRequest } from "@teambot/contracts";
import { callTool, FakeSkills, harness, lastToolResult, makeAgent, makeTask, say } from "./fakes.ts";

describe("skills enforced by the engine", () => {
  it("loads required skills before the first model call and records them from the trace", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "# SEO audit\n1. Pull Search Console data first.", ["seo-audit"]);
    skills.add("keyword-research", "# Keywords");
    skills.offerValue = { required: [], fixed: ["keyword-research"], suggested: [] };
    const outcomes: unknown[] = [];
    const recorder = Object.assign(skills, { recordOutcome: (o: unknown) => void outcomes.push(o) });
    const h = harness([callTool("task_report", { outcome: "failed", summary: "no GSC access" })], { skills: recorder });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Audit example.nl", task: makeTask({ type: "seo-audit" }) });

    expect(run.status).toBe("succeeded");
    expect(skills.loads[0]).toEqual({ skillId: "seo-audit", runId: run.id });
    expect(run.skillsLoaded.map((s) => s.skillId)).toEqual(["seo-audit"]);
    const system = (h.model.requests[0] as GenerateRequest).system ?? "";
    expect(system).toContain("Required skill: seo-audit");
    expect(system).toContain("Pull Search Console data first.");
    expect(system).toContain("- keyword-research: How to do keyword-research");
    const loadedEvent = h.events.find((e) => e.type === "run.skill.loaded");
    expect(loadedEvent?.data).toEqual({ skillId: "seo-audit", version: "1.0.0" });
    expect(h.events.findIndex((e) => e.type === "run.skill.loaded")).toBeLessThan(h.events.findIndex((e) => e.type === "run.usage"));
    expect(outcomes).toEqual([{ runId: run.id, agentId: "agt_seo", skills: [{ skillId: "seo-audit", version: "1.0.0" }], outcome: "failed" }]);
  });

  it("fails the run with a clear error when a required skill cannot be loaded", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "body", ["seo-audit"]);
    skills.failLoad.add("seo-audit");
    const h = harness([say("never")], { skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Audit", task: makeTask({ type: "seo-audit" }) });
    expect(run.status).toBe("failed");
    expect(run.error).toContain('Required skill "seo-audit"');
    expect(h.model.requests).toHaveLength(0);
  });

  it("fails when assertRequiredLoaded still reports missing skills", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "body");
    skills.requiredFor.set("seo-audit", ["seo-audit", "ghost-skill"]);
    skills.offer = async () => ({ required: ["seo-audit"], fixed: [], suggested: [] });
    const h = harness([say("never")], { skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Audit", task: makeTask({ type: "seo-audit" }) });
    expect(run.status).toBe("failed");
    expect(run.error).toBe('Task type "seo-audit" requires skills that are not loaded: ghost-skill');
    expect(h.model.requests).toHaveLength(0);
  });

  it("skill_load records the load; skill_feedback only works for loaded skills", async () => {
    const skills = new FakeSkills();
    skills.add("copywriting", "# Copy\nWrite short.");
    skills.offerValue = { required: [], fixed: [], suggested: [{ skillId: "copywriting", score: 0.8 }] };
    const h = harness(
      [
        callTool("skill_feedback", { skillId: "copywriting", verdict: "worked", reason: "it was great" }),
        callTool("skill_load", { skillId: "copywriting" }),
        callTool("skill_load", { skillId: "copywriting" }),
        callTool("skill_feedback", { skillId: "copywriting", verdict: "worked", reason: "short copy converted" }),
        say("done"),
      ],
      { skills },
    );
    const run = await h.runtime.run({ agent: makeAgent(), input: "Write a title" });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: expect.stringContaining("was not loaded") });
    expect(lastToolResult(h.model.requests[2] as GenerateRequest)).toMatchObject({ body: "# Copy\nWrite short.", version: "1.0.0" });
    expect(lastToolResult(h.model.requests[3] as GenerateRequest)).toMatchObject({ alreadyLoaded: true });
    expect(skills.loads).toHaveLength(1);
    expect(run.skillsLoaded.map((s) => s.skillId)).toEqual(["copywriting"]);
    expect(skills.feedbacks).toEqual([{ skillId: "copywriting", version: "1.0.0", runId: run.id, agentId: "agt_seo", verdict: "worked", reason: "short copy converted" }]);
  });

  it("does not register skill tools when no SkillService is wired", () => {
    const h = harness([]);
    expect(h.gate.tools.has("skill_load")).toBe(false);
    expect(h.gate.tools.has("task_report")).toBe(true);
  });
});
