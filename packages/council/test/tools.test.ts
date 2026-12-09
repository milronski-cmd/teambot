import { PLATFORM_TOOLS, ToolDescriptor, type ToolContext } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { COUNCIL_TOOL_IDS, createChangeLedger, createCouncilTools, createDecisionCouncil, type NecessityCheck } from "../src/index.ts";
import { bus, FakeAgents, FakeApprovals, FakeModels, FakeScheduler, FakeTasks, makeAgent, recorded, T0, TestClock, toolCtx } from "./fakes.ts";

const needed: NecessityCheck = async () => ({ necessity: "needed", reason: "CTR is laag" });

const critic = {
  strongestCounterArgument: "Concurrentie niet opgehaald.",
  flawedPremises: [],
  missingData: [],
  necessity: "needed",
  verdict: "agree",
  notes: "",
};

function env() {
  const clock = new TestClock();
  const { db, events } = bus(clock);
  const tasks = new FakeTasks();
  const scheduler = new FakeScheduler();
  const models = new FakeModels({ replies: { "openai:gpt-5.5": [critic, critic] } });
  const agents = new FakeAgents(makeAgent(), makeAgent({ id: "agt_ads", slug: "ads" }));
  const approvals = new FakeApprovals();
  const council = createDecisionCouncil({ db, events, models, agents, approvals, now: clock.now });
  const ledger = createChangeLedger({ db, events, createTask: tasks.submit, scheduler, agents, necessityCheck: needed, now: clock.now });
  const tools = createCouncilTools({ council, ledger, now: clock.now });
  const call = (id: string, input: Record<string, unknown>, ctx: ToolContext) => {
    const tool = tools.find((t) => t.descriptor.id === id);
    if (!tool) throw new Error(`no tool ${id}`);
    return tool.handler(input, ctx) as Promise<Record<string, unknown>>;
  };
  return { clock, db, events, tasks, scheduler, models, approvals, council, ledger, tools, call };
}

const gscCall = recorded("call_gsc", new Date(T0.getTime() - 3_600_000));

function changeInput(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resource: "site:warmtepompkopen.nl/page:/kopen",
    kind: "page-meta",
    problem: "CTR van /kopen is 1,2% op positie 3, ver onder het gemiddelde",
    evidence: [{ claim: "CTR /kopen (28 dagen)", value: 1.2, source: { kind: "tool", ref: "call_gsc", title: "Google Search Console" } }],
    expectedEffect: "CTR naar minstens 3%",
    metric: "gsc:ctr page=/kopen 28d",
    metricDirection: "up",
    baseline: 1.2,
    measureAfterDays: 28,
    rollbackPlan: "Zet de oude title terug",
    ...over,
  };
}

describe("tool descriptors", () => {
  it("exports the council's platform tools with descriptions from prompts/council/tools.md", () => {
    const { tools } = env();
    expect(tools.map((t) => t.descriptor.id)).toEqual([...COUNCIL_TOOL_IDS]);
    for (const { descriptor } of tools) {
      const id = descriptor.id as keyof typeof PLATFORM_TOOLS;
      expect(PLATFORM_TOOLS[id]).toMatchObject({ owner: "council", action: "internal", base: true });
      expect(descriptor.action).toBe("internal");
      expect(descriptor.description.length).toBeGreaterThan(50);
      expect(() => ToolDescriptor.parse(descriptor)).not.toThrow();
      const props = descriptor.inputSchema["properties"] as Record<string, unknown>;
      expect(props).not.toHaveProperty("agentId");
      expect(props).not.toHaveProperty("taskId");
    }
    const deliberate = tools.find((t) => t.descriptor.id === "council_deliberate")!.descriptor.inputSchema as {
      required: string[];
      properties: Record<string, { description?: string; items?: { properties: Record<string, { description?: string; properties?: Record<string, { description?: string }> }> } }>;
    };
    expect(deliberate.required).toEqual(expect.arrayContaining(["kind", "question", "options", "doNothing", "confidence"]));
    expect(deliberate.properties["recommendedOptionIndex"]?.description).toContain("Index");
    expect(deliberate.properties["options"]?.items?.properties["isUserIdea"]?.description).toContain("user's own idea");
    expect(deliberate.properties["evidence"]?.items?.properties["source"]?.properties?.["ref"]?.description).toContain("tool call");
  });
});

describe("change_propose", () => {
  it("records the change for the calling agent and task, with evidence dated by the gate's recorded call", async () => {
    const { call, ledger } = env();
    const ctx = toolCtx({ taskId: "tsk_1", calls: [gscCall] });

    const out = await call("change_propose", { ...changeInput(), agentId: "agt_ads" }, ctx);

    expect(out).toMatchObject({ status: "proposed", changeProposalId: out["changeId"], necessity: "needed" });
    const record = ledger.get(out["changeId"] as string)!;
    expect(record).toMatchObject({ agentId: "agt_seo", taskId: "tsk_1", metricDirection: "up", baseline: 1.2 });
    expect(record.evidence[0]).toEqual({
      claim: "CTR /kopen (28 dagen)",
      value: "1.2",
      source: { kind: "tool", ref: "call_gsc", title: "Google Search Console", at: gscCall.at },
      trust: "unverified",
    });
  });

  it("downgrades tool evidence without a recorded call to the agent's own claim", async () => {
    const { call, ledger } = env();
    const ctx = toolCtx({ calls: [recorded("call_failed", T0, { ok: false })] });
    const input = changeInput({
      evidence: [
        { claim: "CTR is 1,2%", source: { kind: "tool", ref: "call_invented" } },
        { claim: "CTR is 1,1%", source: { kind: "tool", ref: "call_failed" } },
      ],
    });

    const out = await call("change_propose", input, ctx);

    expect(out).toMatchObject({ status: "rejected", rejectionCode: "missing-evidence", unverifiedEvidence: ["CTR is 1,2%", "CTR is 1,1%"] });
    expect(out).not.toHaveProperty("changeProposalId");
    expect(ledger.get(out["changeId"] as string)?.evidence.map((e) => e.source.kind)).toEqual(["agent", "agent"]);
  });

  it("closes the cooldown hole: only a call made after the last change counts as new data, whatever date the agent writes", async () => {
    const { call, ledger, clock } = env();
    const first = await call("change_propose", changeInput(), toolCtx({ calls: [gscCall] }));
    ledger.markApplied(first["changeId"] as string);
    clock.advanceDays(10);
    const now = clock.now().toISOString();
    const freshCall = recorded("call_fresh", now);
    const ctx = toolCtx({ runId: "run_2", calls: [gscCall, freshCall] });

    const oldData = changeInput({
      evidence: [{ claim: "CTR /kopen", value: "0,9%", source: { kind: "tool", ref: "call_gsc", at: now } }],
    });
    expect(await call("change_propose", oldData, ctx)).toMatchObject({ status: "rejected", rejectionCode: "cooldown" });

    const fakeNew = changeInput({
      evidence: [...(changeInput()["evidence"] as unknown[]), { claim: "CTR gezakt", source: { kind: "tool", ref: "call_made_up" } }],
    });
    expect(await call("change_propose", fakeNew, ctx)).toMatchObject({ status: "rejected", rejectionCode: "cooldown" });

    const newData = changeInput({ evidence: [{ claim: "CTR /kopen na core update", value: "0,4%", source: { kind: "tool", ref: "call_fresh" } }] });
    expect(await call("change_propose", newData, ctx)).toMatchObject({ status: "proposed" });
  });

  it("answers invalid input with a readable 400", async () => {
    const { call } = env();
    await expect(call("change_propose", changeInput({ kind: "banner" }), toolCtx())).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("Invalid input for change_propose: kind"),
    });
  });
});

describe("change_evaluate", () => {
  async function measured() {
    const e = env();
    const out = await e.call("change_propose", changeInput(), toolCtx({ taskId: "tsk_1", calls: [gscCall] }));
    const changeId = out["changeId"] as string;
    e.ledger.markApplied(changeId);
    e.clock.advanceDays(28);
    await e.scheduler.run(e.scheduler.jobs[0]!);
    const measureTaskId = e.ledger.measureTask(changeId)!;
    const measureCall = recorded("call_measure", e.clock.now(), { taskId: measureTaskId });
    return { ...e, changeId, measureTaskId, measureCall };
  }

  it("lets the owning agent report the value in its change-measure task", async () => {
    const { call, changeId, measureTaskId, measureCall, ledger, events } = await measured();
    const ctx = toolCtx({ taskId: measureTaskId, calls: [measureCall] });
    const evidence = [{ claim: "CTR /kopen (28 dagen)", value: "3,4%", source: { kind: "tool", ref: "call_measure", title: "Google Search Console" } }];

    const out = await call("change_evaluate", { changeId, value: 3.4, evidence }, ctx);

    expect(out).toMatchObject({ changeId, status: "kept", verdict: "improved", baseline: 1.2, result: 3.4 });
    expect(ledger.get(changeId)?.evidence.at(-1)?.source).toMatchObject({ kind: "tool", ref: "call_measure", at: measureCall.at });
    expect(events.since(0).filter((e) => e.type === "change.measured")).toHaveLength(1);
    expect(await call("change_evaluate", { changeId, value: 1, evidence }, ctx)).toMatchObject({ status: "kept", alreadyEvaluated: true });
  });

  it("accepts an honest 'could not measure' as inconclusive", async () => {
    const { call, changeId, measureTaskId } = await measured();
    const evidence = [{ claim: "Search Console geeft voor /kopen geen data meer", source: { kind: "agent" } }];
    const out = await call("change_evaluate", { changeId, evidence }, toolCtx({ taskId: measureTaskId }));
    expect(out).toMatchObject({ status: "kept", verdict: "inconclusive" });
  });

  it("refuses other agents, other tasks and values without data", async () => {
    const { call, changeId, measureTaskId, measureCall } = await measured();
    const ads = makeAgent({ id: "agt_ads", slug: "ads" });
    const proof = [{ claim: "CTR", value: "3,4%", source: { kind: "tool", ref: "call_measure" } }];

    await expect(call("change_evaluate", { changeId, value: 3.4, evidence: proof }, toolCtx({ agent: ads, taskId: measureTaskId, calls: [measureCall] }))).rejects.toMatchObject({ status: 403, code: "not-owner" });
    await expect(call("change_evaluate", { changeId, value: 3.4, evidence: proof }, toolCtx({ taskId: "tsk_other", calls: [measureCall] }))).rejects.toMatchObject({ status: 403, code: "not-measure-task" });
    await expect(call("change_evaluate", { changeId, value: 3.4, evidence: proof }, toolCtx({ taskId: measureTaskId }))).rejects.toMatchObject({ status: 400, code: "missing-evidence" });
    await expect(call("change_evaluate", { changeId: "chg_missing", value: 3.4, evidence: proof }, toolCtx({ taskId: measureTaskId }))).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a change that was not applied", async () => {
    const { call } = env();
    const out = await call("change_propose", changeInput(), toolCtx({ calls: [gscCall] }));
    await expect(call("change_evaluate", { changeId: out["changeId"], evidence: [] }, toolCtx())).rejects.toMatchObject({ status: 409 });
  });
});

describe("council_deliberate", () => {
  const volumeCall = recorded("call_volume", new Date(T0.getTime() - 600_000), { toolId: "dataforseo_keyword_volume" });
  const input = (refs: { radar: string; kopen: string }) => ({
    kind: "strategy",
    question: "Welke domeinnaam voor de nieuwe warmtepomp-leadsite?",
    userIdea: "warmtepompenradar.nl",
    recommendation: "Registreer warmtepompkopen.nl (2.400/mnd) in plaats van warmtepompenradar.nl (0/mnd)",
    recommendedOptionIndex: 1,
    options: [
      { title: "warmtepompenradar.nl", description: "Idee van de gebruiker", isUserIdea: true },
      { title: "warmtepompkopen.nl", description: "Exact-match op het hoofdzoekwoord" },
      { title: "Offertevergelijker", description: "Offertes bij meerdere installateurs" },
    ],
    doNothing: { assessment: "Geen site, geen leads", isBest: false },
    evidence: [
      { claim: "Zoekvolume 'warmtepompenradar'", value: "0/mnd", source: { kind: "tool", ref: refs.radar } },
      { claim: "Zoekvolume 'warmtepomp kopen'", value: 2400, source: { kind: "tool", ref: refs.kopen } },
    ],
    confidence: 0.75,
  });

  it("deliberates for the calling agent with verified evidence and returns what the agent needs next", async () => {
    const { call, council, models, approvals } = env();
    const ctx = toolCtx({ taskId: "tsk_domain", calls: [volumeCall] });

    const out = await call("council_deliberate", { ...input({ radar: "call_volume", kopen: "call_volume" }), agentId: "agt_ads" }, ctx);

    expect(models.calls).toHaveLength(1);
    expect(out).toMatchObject({
      status: "proposed",
      needsUserApproval: true,
      contradictsUser: true,
      approvalId: approvals.requests[0]?.id,
      warnings: [],
      critique: { model: "openai:gpt-5.5", verdict: "agree", necessity: "needed" },
    });
    expect(out["advice"]).toContain("jouw idee (warmtepompenradar.nl)");
    const record = council.get(out["decisionId"] as string)!;
    expect(record.proposal).toMatchObject({ agentId: "agt_seo", taskId: "tsk_domain" });
    expect(record.proposal.evidence[1]).toMatchObject({ value: "2400", source: { kind: "tool", ref: "call_volume", title: "dataforseo_keyword_volume", at: volumeCall.at } });
  });

  it("answers needs-data without a model call when the evidence does not trace back to real calls", async () => {
    const { call, models } = env();
    const out = await call("council_deliberate", input({ radar: "call_x", kopen: "call_y" }), toolCtx({ calls: [volumeCall] }));
    expect(models.calls).toHaveLength(0);
    expect(out).toMatchObject({ status: "needs-data", critique: { verdict: "needs-data" }, unverifiedEvidence: ["Zoekvolume 'warmtepompenradar'", "Zoekvolume 'warmtepomp kopen'"] });
  });

  it("passes the council's validation errors back to the agent", async () => {
    const { call } = env();
    const bad = { ...input({ radar: "call_volume", kopen: "call_volume" }), recommendedOptionIndex: 7 };
    await expect(call("council_deliberate", bad, toolCtx({ calls: [volumeCall] }))).rejects.toMatchObject({ status: 400, message: expect.stringContaining("out of range") });
  });
});
