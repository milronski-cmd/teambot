import { describe, expect, it } from "vitest";
import type { GenerateRequest } from "@teambot/contracts";
import { callTool, FakeGate, FakeSkills, harness, makeAgent, makeTask, say, tool } from "./fakes.ts";

describe("skills enforced by the engine", () => {
  it("loads required skills before the first model call; Run.skillsLoaded comes from the skill service's record", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "# SEO audit\n1. Pull Search Console data first.", ["seo-audit"]);
    skills.add("keyword-research", "# Keywords");
    skills.offerValue = { required: [], fixed: ["keyword-research"], suggested: [] };
    const h = harness([callTool("task_report", { outcome: "failed", summary: "no GSC access" })], { skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Audit example.nl", task: makeTask({ type: "seo-audit" }) });

    expect(run.status).toBe("succeeded");
    expect(skills.loads[0]).toMatchObject({ skillId: "seo-audit", runId: run.id, agentId: "agt_seo" });
    expect(run.skillsLoaded.map((s) => s.skillId)).toEqual(["seo-audit"]);
    const system = (h.model.requests[0] as GenerateRequest).system ?? "";
    expect(system).toContain("Required skill: seo-audit");
    expect(system).toContain("Pull Search Console data first.");
    expect(system).toContain("- keyword-research: How to do keyword-research");
    expect(h.events.some((e) => e.type === "run.skill.loaded")).toBe(false);
    expect(skills.outcomes).toEqual([{ runId: run.id, outcome: "failed" }]);
  });

  it("picks up skills loaded during the run (skill_load is the skill package's tool)", async () => {
    const skills = new FakeSkills();
    skills.add("copywriting", "# Copy");
    const gate = new FakeGate();
    gate.register(tool("skill_load", { action: "read" }), async (input, ctx) => skills.load(String(input["skillId"]), ctx.runId, ctx.agent.id));
    const h = harness([callTool("skill_load", { skillId: "copywriting" }), say("done")], { skills, tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Write a title" });
    expect(run.skillsLoaded.map((s) => s.skillId)).toEqual(["copywriting"]);
    const updates = h.events.filter((e) => e.type === "run.updated").map((e) => (e.type === "run.updated" ? e.data.skillsLoaded.length : -1));
    expect(updates).toEqual([0, 1]);
  });

  it("fails the run with a clear error when a required skill cannot be loaded", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "body", ["seo-audit"]);
    skills.failLoad.add("seo-audit");
    const h = harness([say("never")], { skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Audit", task: makeTask({ type: "seo-audit" }) });
    expect(run.status).toBe("failed");
    expect(run.error).toContain('required skill "seo-audit"');
    expect(run.report).toMatchObject({ outcome: "stuck", by: "engine" });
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

  it("does not run the required-skill check for chat turns", async () => {
    const skills = new FakeSkills();
    skills.requiredFor.set("general", ["ghost-skill"]);
    skills.offer = async () => ({ required: [], fixed: [], suggested: [] });
    const h = harness([say("hi")], { skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "hi" });
    expect(run.status).toBe("succeeded");
  });
});
