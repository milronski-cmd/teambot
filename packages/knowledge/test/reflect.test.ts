import { describe, expect, it } from "vitest";
import type { ChatMessage, Run } from "@teambot/contracts";
import { reflectionGate, transcriptStats } from "../src/reflect.ts";
import { agent, fakeAgents, fakeEvents, fakeSkills, setup, type ModelHandler } from "./helpers.ts";

const run = (over: Partial<Run> = {}): Run => ({
  id: "run_1",
  agentId: "agt_seo",
  model: "fake:cheap",
  status: "succeeded",
  skillsLoaded: [],
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
  startedAt: "2026-12-08T17:00:00.000Z",
  endedAt: "2026-12-08T17:01:00.000Z",
  ...over,
});

const text = (role: ChatMessage["role"], t: string): ChatMessage => ({ role, parts: [{ type: "text", text: t }] });

const trivial: ChatMessage[] = [text("user", "What time is my dentist appointment tomorrow?"), text("assistant", "Tomorrow at 10:30.")];

const corrected: ChatMessage[] = [
  text("user", "Rewrite the meta title for /kopen."),
  { role: "assistant", parts: [{ type: "tool-call", callId: "c1", toolId: "site_update_meta", input: { page: "/kopen" } }] },
  { role: "tool", parts: [{ type: "tool-result", callId: "c1", toolId: "site_update_meta", output: "Rejected: no change proposal with evidence attached", isError: true }] },
  text("assistant", "The update was rejected. I will attach the Search Console CTR data as evidence and retry."),
  text("user", "Always check the cooldown before proposing a meta title change, the page was changed 10 days ago."),
  text("assistant", "Understood, I will check the change ledger cooldown first."),
];

const lesson = {
  kind: "lesson",
  title: "Check the change-ledger cooldown before proposing page-meta changes",
  diff: "Before proposing a page-meta change, look up the last change on that resource in the change ledger; do not propose during the cooldown.",
  rationale: "The user corrected this; proposals during the cooldown are rejected and waste a run.",
  evidence: "Always check the cooldown before proposing a meta title change",
};

describe("reflect", () => {
  it("a trivial successful run produces nothing and makes no model call", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }) });
    expect(await svc.reflect(run(), trivial)).toEqual([]);
    expect(model.calls).toHaveLength(0);
    expect(svc.proposals()).toEqual([]);
  });

  it("an unfinished run is not reflected on (yet)", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }) });
    expect(await svc.reflect(run({ status: "running" }), corrected)).toEqual([]);
    expect(model.calls).toHaveLength(0);
  });

  it("the model may return nothing for a non-trivial run, and that is the result", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [] }) });
    expect(await svc.reflect(run(), corrected)).toEqual([]);
    expect(model.calls).toHaveLength(1);
    const system = model.calls[0]!.req.system ?? "";
    expect(system).toContain("An empty list is a correct, complete answer");
    expect(system).not.toMatch(/missed (learning )?opportunity/i);
  });

  it("turns a grounded correction into a stored lesson proposal", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }), agents: fakeAgents([agent("agt_seo", "SEO specialist")]) });
    const out = await svc.reflect(run(), corrected);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: "lesson", runId: "run_1", source: "run", target: "private:agt_seo", agentId: "agt_seo", status: "proposed", testResult: "not-run" });
    expect(out[0]!.rationale).toContain('Evidence: "Always check the cooldown');
    expect(svc.proposals("proposed").map((p) => p.id)).toEqual([out[0]!.id]);
    expect(model.calls[0]!.req.role).toBe("cheap");
    expect(model.calls[0]!.req.agentId).toBe("agt_seo");
    expect(model.calls[0]!.input.transcript).toContain("tool-result site_update_meta (error)");
  });

  it("drops proposals whose evidence is not in the transcript, skill patches for skills the run did not load, and enforces the per-run cap", async () => {
    const drafts = [
      { ...lesson, title: "Invented lesson", evidence: "the user said they love long reports" },
      { kind: "skill-patch", title: "Fix the meta skill", diff: "+ check cooldown", rationale: "It missed a step.", evidence: "Always check the cooldown before proposing", skillId: "seo-meta" },
      lesson,
      { ...lesson, kind: "memory", title: "Page /kopen was changed recently", evidence: "the page was changed 10 days ago" },
      { ...lesson, kind: "new-skill", title: "Meta title workflow", evidence: "Rewrite the meta title for /kopen" },
      { ...lesson, kind: "memory", title: "Fourth proposal", evidence: "Understood, I will check the change ledger" },
    ];
    const { svc } = setup({ handler: () => ({ proposals: drafts }) });
    const out = await svc.reflect(run(), corrected);
    expect(out.map((p) => p.title)).toEqual([lesson.title, "Page /kopen was changed recently", "Meta title workflow"]);

    const skillBody = "# SEO meta\n\n1. Read the page.\n2. Write the new title.\n";
    const patch = { ...drafts[1], edits: [{ find: "2. Write the new title.", replace: "2. Check the change-ledger cooldown.\n3. Write the new title." }] };
    const events = fakeEvents();
    const sk = fakeSkills(events.bus, { "seo-meta": skillBody });
    const { svc: svc2, model } = setup({ handler: () => ({ proposals: [patch, { ...patch, title: "Same patch for an unknown skill", skillId: "other" }] }), skills: sk.skills, events: events.bus });
    const withSkill = await svc2.reflect(run({ skillsLoaded: [{ skillId: "seo-meta", version: "1", at: "2026-12-08T17:00:10.000Z" }] }), corrected);
    expect(model.calls[0]!.input.skills).toEqual([{ id: "seo-meta", body: skillBody }]);
    expect(withSkill).toHaveLength(1);
    // One run is one task: the patch waits for a second task (learning.test.ts "skill patches need more than one task").
    expect(withSkill[0]).toMatchObject({ kind: "skill-patch", target: "seo-meta", status: "proposed" });
    expect(withSkill[0]!.diff).toBe("--- skill:seo-meta\n+++ skill:seo-meta\n@@ edit 1 @@\n-2. Write the new title.\n+2. Check the change-ledger cooldown.\n+3. Write the new title.");
  });

  it("drops a skill patch whose edits do not match the skill text exactly", async () => {
    const events = fakeEvents();
    const sk = fakeSkills(events.bus, { "seo-meta": "# SEO meta\n1. Read the page.\n" });
    const draft = { ...lesson, kind: "skill-patch", skillId: "seo-meta", edits: [{ find: "2. Write the title.", replace: "x" }] };
    const { svc } = setup({ handler: () => ({ proposals: [draft] }), skills: sk.skills, events: events.bus });
    expect(await svc.reflect(run({ skillsLoaded: [{ skillId: "seo-meta", version: "1", at: "2026-12-08T17:00:10.000Z" }] }), corrected)).toEqual([]);
  });

  it("a paused run is not reflected on; its task goes on in a new run", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }) });
    expect(await svc.reflect(run({ status: "paused" }), corrected)).toEqual([]);
    expect(model.calls).toHaveLength(0);
  });

  it("is idempotent per run and does not duplicate an open proposal from another run", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }) });
    const first = await svc.reflect(run(), corrected);
    expect(await svc.reflect(run(), corrected)).toEqual(first);
    expect(model.calls).toHaveLength(1);
    expect(await svc.reflect(run({ id: "run_2" }), corrected)).toEqual([]);
    expect(svc.proposals()).toHaveLength(1);
  });

  it("stops adding when the open queue for the agent is full, and expires stale proposals", async () => {
    const titles = ["Check cooldowns before meta edits", "Attach CTR evidence to proposals", "Prefer internal links over rewrites", "Verify schema after deploys"];
    let n = 0;
    const handler: ModelHandler = () => ({ proposals: [{ ...lesson, title: titles[n++] }] });
    const { svc, clock, model } = setup({ handler, limits: { maxPendingPerAgent: 2, proposalTtlDays: 30 } });
    await svc.reflect(run({ id: "run_a" }), corrected);
    await svc.reflect(run({ id: "run_b" }), corrected);
    const calls = model.calls.length;
    expect(await svc.reflect(run({ id: "run_c" }), corrected)).toEqual([]);
    expect(model.calls.length).toBe(calls);
    expect(svc.proposals("proposed")).toHaveLength(2);

    clock.advance(31 * 86_400_000);
    expect(svc.proposals("proposed")).toHaveLength(0);
    expect(svc.proposals("rejected")).toHaveLength(2);
    expect(await svc.reflect(run({ id: "run_d" }), corrected)).toHaveLength(1);
  });

  it("lets the person reject a proposal; unknown ids are 404 and wrong states 409", async () => {
    const { svc } = setup({ handler: () => ({ proposals: [lesson] }) });
    const [p] = await svc.reflect(run(), corrected);
    expect((await svc.act(p!.id, "reject")).status).toBe("rejected");
    expect(svc.proposals("rejected")).toHaveLength(1);
    await expect(svc.act(p!.id, "reject")).rejects.toMatchObject({ status: 409 });
    await expect(svc.act(p!.id, "rollback")).rejects.toMatchObject({ status: 409 });
    await expect(svc.act("lrn_missing", "approve")).rejects.toMatchObject({ status: 404, code: "not-found" });
    await expect(svc.act(p!.id, "approve")).rejects.toMatchObject({ status: 409, code: "not-wired" });
  });

  it("a rejected lesson is not proposed again by a later run", async () => {
    const { svc, model } = setup({ handler: () => ({ proposals: [lesson] }) });
    const [p] = await svc.reflect(run(), corrected);
    await svc.act(p!.id, "reject");
    expect(await svc.reflect(run({ id: "run_2" }), corrected)).toEqual([]);
    expect(model.calls).toHaveLength(2);
  });

  it("forgets old rejected proposals and reflection records after the history window", async () => {
    const { svc, clock, db } = setup({ handler: () => ({ proposals: [lesson] }), limits: { historyDays: 10, proposalTtlDays: 30 } });
    const [p] = await svc.reflect(run(), corrected);
    await svc.act(p!.id, "reject");
    clock.advance(11 * 86_400_000);
    expect(svc.proposals()).toEqual([]);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM knowledge_reflections")!.n).toBe(0);
  });

  it("gate details: failed runs and user follow-ups are worth a look", () => {
    expect(reflectionGate(run(), transcriptStats(trivial))).toEqual({ reflect: false, reason: "trivial-success" });
    expect(reflectionGate(run({ status: "failed" }), transcriptStats(trivial))).toEqual({ reflect: true });
    expect(reflectionGate(run(), transcriptStats(corrected))).toEqual({ reflect: true });
    expect(transcriptStats(corrected)).toMatchObject({ userMessages: 2, toolCalls: 1, toolErrors: 1 });
  });
});
