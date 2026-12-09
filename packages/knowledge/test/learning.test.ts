import { describe, expect, it } from "vitest";
import type { ChatMessage, Run } from "@teambot/contracts";
import { parseScope } from "../src/learning.ts";
import { agent, fakeAgents, fakeEvents, fakeMemory, fakeSkills, setup, type ModelHandler } from "./helpers.ts";

const run = (over: Partial<Run> = {}): Run => ({
  id: "run_1",
  agentId: "agt_seo",
  model: "fake:cheap",
  status: "failed",
  skillsLoaded: [],
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
  startedAt: "2026-12-08T17:00:00.000Z",
  endedAt: "2026-12-08T17:01:00.000Z",
  ...over,
});
const text = (role: ChatMessage["role"], t: string): ChatMessage => ({ role, parts: [{ type: "text", text: t }] });
const transcript: ChatMessage[] = [
  text("user", "Update the meta titles on the shop pages."),
  text("assistant", "Done, I rewrote eight titles."),
  text("user", "Always check the cooldown before proposing a meta title change, the page was changed 10 days ago."),
];
const evidence = "Always check the cooldown before proposing a meta title change";

const lesson = { kind: "lesson", title: "Check the cooldown before meta changes", diff: "Check the change-ledger cooldown before proposing a meta change.", rationale: "The user corrected this.", evidence };
const skillBody = "# SEO meta\n\n1. Read the page.\n2. Write the new title.\n";
const patch = {
  kind: "skill-patch",
  title: "Meta skill: check the cooldown first",
  rationale: "The skill missed the cooldown check.",
  evidence,
  skillId: "seo-meta",
  edits: [{ find: "2. Write the new title.", replace: "2. Check the change-ledger cooldown.\n3. Write the new title." }],
};
const newSkill = {
  kind: "new-skill",
  title: "Meta title rewrite workflow",
  skillName: "Meta Title Rewrite",
  description: "Rewrite page meta titles safely: when the user asks for new titles.",
  diff: "1. Check the cooldown in the change ledger.\n2. Draft titles with the main keyword first.\n3. Propose the change with CTR evidence.",
  rationale: "Repeatable procedure.",
  evidence,
};

const answering = (...proposals: unknown[]): ModelHandler => () => ({ proposals });
const loaded = { skillsLoaded: [{ skillId: "seo-meta", version: "1", at: "2026-12-08T17:00:10.000Z" }] };

function learningSetup(opts: { handler: ModelHandler; policy?: "always" | "ask" | "never"; teamId?: string; verdict?: "shadow" | "rejected" | "proposed" | "silent"; minTasks?: number }) {
  const events = fakeEvents();
  const mem = fakeMemory();
  const sk = fakeSkills(events.bus, { "seo-meta": skillBody }, opts.verdict ? { verdict: opts.verdict } : {});
  const seo = agent("agt_seo", "SEO specialist", "", { ...(opts.teamId ? { teamId: opts.teamId } : {}), skills: ["seo-meta"] });
  seo.access.policy.internal = opts.policy ?? "always";
  const ctx = setup({ handler: opts.handler, events: events.bus, memory: mem.memory, skills: sk.skills, agents: fakeAgents([seo]), ...(opts.minTasks ? { limits: { skillPatchMinTasks: opts.minTasks } } : {}) });
  return { ...ctx, events, mem, sk };
}

describe("learning activation", () => {
  it("activates a lesson in memory at once when the agent's internal policy is always, and rollback forgets it", async () => {
    const { svc, mem } = learningSetup({ handler: answering(lesson) });
    const [p] = await svc.reflect(run(), transcript);
    expect(p).toMatchObject({ status: "active", target: "private:agt_seo", source: "run" });
    expect(mem.writes).toEqual([
      {
        actor: "system:knowledge",
        draft: expect.objectContaining({
          kind: "lesson",
          scope: { level: "private", agentId: "agt_seo" },
          title: lesson.title,
          content: lesson.diff,
          source: expect.objectContaining({ kind: "agent", ref: "run:run_1" }),
          tags: ["learning", `learning:${p!.id}`],
        }),
      },
    ]);
    const back = await svc.act(p!.id, "rollback");
    expect(back.status).toBe("rolled-back");
    expect(mem.forgotten).toEqual([{ id: "mem_1", actor: "system:knowledge" }]);
    await expect(svc.act(p!.id, "rollback")).rejects.toMatchObject({ status: 409 });
  });

  it("a lesson memory already holds in that scope is not stored twice: memory.remember decides (run 2)", async () => {
    const { svc, mem } = learningSetup({ handler: answering(lesson) });
    const known = mem.memory.write({ kind: "lesson", scope: { level: "private", agentId: "agt_seo" }, content: "Check the cooldown first.", source: { kind: "agent", at: "2026-12-08T17:00:00.000Z" } }, "system:knowledge");
    const remembered: string[] = [];
    mem.memory.remember = async (draft) => {
      remembered.push(draft.content);
      return { item: known, stored: false };
    };
    const [p] = await svc.reflect(run(), transcript);
    expect(remembered).toEqual([lesson.diff]);
    expect(p).toMatchObject({ status: "rejected" });
    expect(mem.writes).toHaveLength(1);
  });

  it("with policy ask the proposal waits for the person; approve activates it", async () => {
    const { svc, mem } = learningSetup({ handler: answering({ ...lesson, kind: "memory", title: "The shop pages were changed recently", diff: "The shop pages' meta titles were changed on 28 Nov 2026." }), policy: "ask" });
    const [p] = await svc.reflect(run(), transcript);
    expect(p!.status).toBe("proposed");
    expect(mem.writes).toHaveLength(0);
    const active = await svc.act(p!.id, "approve");
    expect(active.status).toBe("active");
    expect(mem.writes[0]!.draft).toMatchObject({ kind: "fact" });
    await expect(svc.act(p!.id, "approve")).rejects.toMatchObject({ status: 409 });
  });

  it("team scope only for agents in a team; global is narrowed to the team or the agent", async () => {
    const team = learningSetup({ handler: answering({ ...lesson, scope: "global" }), teamId: "tem_seo" });
    const [a] = await team.svc.reflect(run(), transcript);
    expect(a!.target).toBe("team:tem_seo");
    expect(team.mem.writes[0]!.draft.scope).toEqual({ level: "team", teamId: "tem_seo" });
    const solo = learningSetup({ handler: answering({ ...lesson, scope: "team" }) });
    const [b] = await solo.svc.reflect(run(), transcript);
    expect(b!.target).toBe("private:agt_seo");
    expect(parseScope("global", "agt_x")).toEqual({ level: "global" });
    expect(parseScope("nonsense", "agt_x")).toEqual({ level: "private", agentId: "agt_x" });
  });

  it("a lesson memory refuses is rejected; a memory outage leaves it for later with a warning", async () => {
    const refused = learningSetup({ handler: answering(lesson) });
    refused.mem.memory.write = () => {
      throw Object.assign(new Error("looks like a prompt injection"), { status: 422, code: "rejected" });
    };
    const [a] = await refused.svc.reflect(run(), transcript);
    expect(a!.status).toBe("rejected");

    const down = learningSetup({ handler: answering(lesson) });
    down.mem.memory.write = () => {
      throw new Error("disk full");
    };
    const [b] = await down.svc.reflect(run(), transcript);
    expect(b!.status).toBe("proposed");
    expect(down.events.of("system")).toEqual([{ type: "system", data: { level: "warn", message: expect.stringContaining("disk full") } }]);
  });
});

describe("skill patches need more than one task (run 2)", () => {
  it("a patch from one task waits; the same patch from a second task hands it to the skills service", async () => {
    const { svc, sk } = learningSetup({ handler: answering(patch) });
    const [first] = await svc.reflect(run({ ...loaded, taskId: "tsk_a" }), transcript);
    expect(first).toMatchObject({ status: "proposed", target: "seo-meta" });
    expect(sk.recs.get("seo-meta")!.versions).toHaveLength(1);

    // A second run of the same task (rework) is no new evidence.
    const [again] = await svc.reflect(run({ ...loaded, id: "run_2", taskId: "tsk_a" }), transcript);
    expect(again).toBeUndefined();
    expect(svc.proposals("proposed").map((p) => p.id)).toEqual([first!.id]);

    const [second] = await svc.reflect(run({ ...loaded, id: "run_3", taskId: "tsk_b" }), transcript);
    expect(second).toMatchObject({ id: first!.id, status: "shadow" });
    expect(sk.recs.get("seo-meta")!.versions[1]!.body).toContain("2. Check the change-ledger cooldown.");
    expect(svc.proposals("shadow").map((p) => p.id)).toEqual([first!.id]);
  });

  it("two tasks with different patches to the same skill count as two; a person can approve a waiting patch", async () => {
    const other = { ...patch, title: "Meta skill: read the ledger history of the page", edits: [{ find: "1. Read the page.", replace: "1. Read the page and its change history." }] };
    let n = 0;
    const two = learningSetup({ handler: () => ({ proposals: [n++ === 0 ? patch : other] }) });
    const [a] = await two.svc.reflect(run({ ...loaded, taskId: "tsk_a" }), transcript);
    const [b] = await two.svc.reflect(run({ ...loaded, id: "run_2", taskId: "tsk_b" }), transcript);
    expect(a!.status).toBe("proposed");
    expect(b).toMatchObject({ status: "shadow", title: other.title });

    const one = learningSetup({ handler: answering(patch) });
    const [held] = await one.svc.reflect(run({ ...loaded, taskId: "tsk_a" }), transcript);
    expect(held!.status).toBe("proposed");
    expect((await one.svc.act(held!.id, "approve")).status).toBe("shadow");
  });
});

describe("skill patches", () => {
  it("go to the skills service as a shadow version and follow its verdict through skill.version events", async () => {
    const { svc, sk } = learningSetup({ handler: answering(patch), minTasks: 1 });
    const [p] = await svc.reflect(run(loaded), transcript);
    expect(p).toMatchObject({ status: "shadow", target: "seo-meta", testResult: "not-run" });
    expect(sk.recs.get("seo-meta")!.versions[1]!.body).toBe("# SEO meta\n\n1. Read the page.\n2. Check the change-ledger cooldown.\n3. Write the new title.\n");
    await expect(svc.act(p!.id, "reject")).rejects.toMatchObject({ status: 409, code: "in-shadow" });

    await sk.promote("seo-meta");
    expect(svc.proposals("active").map((x) => x.id)).toEqual([p!.id]);
    expect(svc.proposals("active")[0]!.testResult).toBe("passed");

    const back = await svc.act(p!.id, "rollback");
    expect(back.status).toBe("rolled-back");
    expect(sk.actions).toContainEqual({ skillId: "seo-meta", action: "rollback" });
    expect(sk.activeBody("seo-meta")).toBe(skillBody);
  });

  it("a regression rollback by the skills service is mirrored", async () => {
    const { svc, sk, events } = learningSetup({ handler: answering(patch), minTasks: 1 });
    const [p] = await svc.reflect(run(loaded), transcript);
    await sk.promote("seo-meta");
    events.bus.publish({ type: "skill.version", data: { skillId: "seo-meta", version: "2", state: "rolled-back", reason: "regression" } });
    expect(svc.proposals("rolled-back").map((x) => [x.id, x.testResult])).toEqual([[p!.id, "failed"]]);
  });

  it("does not roll back a newer version that replaced the patched one", async () => {
    const { svc, sk } = learningSetup({ handler: answering(patch), minTasks: 1 });
    const [p] = await svc.reflect(run(loaded), transcript);
    await sk.promote("seo-meta");
    await sk.skills.proposeVersion("seo-meta", "# SEO meta v3\n", "someone else");
    await sk.promote("seo-meta");
    await expect(svc.act(p!.id, "rollback")).rejects.toMatchObject({ status: 409, code: "superseded" });
  });

  it("a version the skills service rejects (trigger evals) is rejected with testResult failed", async () => {
    const { svc } = learningSetup({ handler: answering(patch), minTasks: 1, verdict: "rejected" });
    const [p] = await svc.reflect(run(loaded), transcript);
    expect(p).toMatchObject({ status: "rejected", testResult: "failed" });
  });

  it("a version held for review on the skill counts as handed over (shadow)", async () => {
    const { svc } = learningSetup({ handler: answering(patch), minTasks: 1, verdict: "proposed" });
    const [p] = await svc.reflect(run(loaded), transcript);
    expect(p!.status).toBe("shadow");
  });

  it("when the skills service takes no version, the proposal is rejected instead of pretending", async () => {
    const { svc } = learningSetup({ handler: answering(patch), minTasks: 1, verdict: "silent" });
    const [p] = await svc.reflect(run(loaded), transcript);
    expect(p!.status).toBe("rejected");
  });

  it("approve refuses a patch whose skill changed since the proposal", async () => {
    const { svc, sk } = learningSetup({ handler: answering(patch), policy: "ask" });
    const [p] = await svc.reflect(run(loaded), transcript);
    expect(p!.status).toBe("proposed");
    sk.recs.get("seo-meta")!.versions[0]!.body = "# SEO meta, rewritten\n";
    await expect(svc.act(p!.id, "approve")).rejects.toMatchObject({ status: 409, code: "skill-changed" });
    expect(svc.proposals("proposed").map((x) => x.id)).toEqual([p!.id]);
  });
});

describe("new skills", () => {
  it("always wait for the person; approve creates the skill as system:knowledge, never mandatory", async () => {
    const { svc, sk } = learningSetup({ handler: answering(newSkill) });
    const [p] = await svc.reflect(run(), transcript);
    expect(p).toMatchObject({ status: "proposed", kind: "new-skill", target: "meta-title-rewrite" });
    expect(p!.diff).toBe(`---\nname: meta-title-rewrite\ndescription: "${newSkill.description}"\n---\n\n${newSkill.diff}\n`);
    expect(sk.created).toHaveLength(0);

    const shadow = await svc.act(p!.id, "approve");
    expect(shadow.status).toBe("shadow");
    expect(sk.created).toEqual([{ actor: "system:knowledge", input: { name: "meta-title-rewrite", description: newSkill.description, body: newSkill.diff } }]);
    expect(sk.created[0]!.input.requiredForTaskTypes).toBeUndefined();

    await sk.promote("meta-title-rewrite");
    expect((await svc.proposals("active"))[0]!.id).toBe(p!.id);
    expect((await svc.act(p!.id, "rollback")).status).toBe("rolled-back");
    expect(sk.actions.at(-1)).toEqual({ skillId: "meta-title-rewrite", action: "archive" });
  });

  it("rejecting a new skill still in shadow archives it", async () => {
    const { svc, sk } = learningSetup({ handler: answering(newSkill) });
    const [p] = await svc.reflect(run(), transcript);
    await svc.act(p!.id, "approve");
    expect((await svc.act(p!.id, "reject")).status).toBe("rejected");
    expect(sk.recs.get("meta-title-rewrite")!.meta.status).toBe("archived");
  });
});

describe("forwarded links", () => {
  it("proposals have no run, source forwarded, and memory records the link as a web source", async () => {
    const url = "https://example-seo-blog.com/cooldowns";
    const page = `<html><head><title>Cooldowns</title></head><body><article><p>Our test: changing a meta title again within 14 days reset the ranking gains every time.</p></article></body></html>`;
    const handler: ModelHandler = () => ({
      verdict: "useful",
      reasoning: "Concrete test.",
      summary: "A blog reports that re-editing meta titles within 14 days reset ranking gains.",
      proposals: [{ kind: "lesson", title: "Wait 14 days between meta title edits", diff: "Do not edit a page's meta title again within 14 days.", rationale: "Measured.", evidence: "changing a meta title again within 14 days reset the ranking gains" }],
    });
    const events = fakeEvents();
    const mem = fakeMemory();
    const { svc } = setup({ handler, events: events.bus, memory: mem.memory, routes: { [url]: { body: page, contentType: "text/html" } } });
    const res = await svc.evaluateForwarded(url, "agt_seo");
    expect(res.proposals).toHaveLength(1);
    expect(res.proposals[0]).toMatchObject({ source: "forwarded", status: "active" });
    expect(res.proposals[0]!.runId).toBeUndefined();
    expect(mem.writes[0]!.draft.source).toMatchObject({ kind: "web", url });
    expect(events.of("knowledge.added")).toEqual([{ type: "knowledge.added", data: { itemId: expect.stringMatching(/^kno_/), agentIds: ["agt_seo"] } }]);
  });
});
