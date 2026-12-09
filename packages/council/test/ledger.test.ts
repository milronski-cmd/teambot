import { JOB_KIND, type ChangeProposal, type ProposalInput } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createChangeLedger, createDecisionCouncil, judgeEffect, MEASURE_QUEUE, type ChangeLedgerDeps, type NecessityCheck } from "../src/index.ts";
import { bus, ev, FakeAgents, FakeApprovals, FakeMemory, FakeModels, FakeScheduler, FakeTasks, makeAgent, T0, TestClock } from "./fakes.ts";

function titleChange(over: Partial<ChangeProposal> = {}): ChangeProposal {
  return {
    resource: "site:warmtepompkopen.nl/page:/kopen",
    kind: "page-meta",
    problem: "CTR van /kopen is 1,2% op positie 3, ver onder het gemiddelde",
    evidence: [ev("CTR /kopen (28 dagen)", "1,2%", { title: "Google Search Console", ref: "gsc" })],
    expectedEffect: "CTR naar minstens 3%",
    metric: "gsc:ctr page=/kopen 28d",
    measureAfterDays: 28,
    rollbackPlan: "Zet de oude title 'Warmtepomp kopen | Warmtepompkopen.nl' terug",
    ...over,
  };
}

const needed: NecessityCheck = async () => ({ necessity: "needed", reason: "CTR is laag" });

function setup(over: Partial<ChangeLedgerDeps> = {}) {
  const clock = new TestClock();
  const { db, events } = bus(clock);
  const tasks = new FakeTasks();
  const scheduler = new FakeScheduler();
  const memory = new FakeMemory();
  const agents = new FakeAgents(makeAgent({ teamId: "tem_seo" }), makeAgent({ id: "agt_ads", slug: "ads", language: "en" }));
  const ledger = createChangeLedger({
    db,
    events,
    createTask: tasks.submit,
    scheduler,
    memory,
    agents,
    necessityCheck: needed,
    now: clock.now,
    ...over,
  } as ChangeLedgerDeps);
  return { db, events, clock, tasks, scheduler, memory, agents, ledger };
}

const recorded = (events: ReturnType<typeof bus>["events"], type: "change.recorded" | "change.measured" = "change.recorded") =>
  events.since(0).flatMap((e) => (e.type === type ? [e.data] : []));

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

describe("ChangeLedger.propose", () => {
  it("rejects a change without evidence, records it and announces it as a change", async () => {
    const { ledger, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [] }));

    expect(r.status).toBe("rejected");
    expect(r.rejectionCode).toBe("missing-evidence");
    expect(r.rejectionReason).toContain("geen bewijs");
    expect(ledger.list({ status: ["rejected"] })).toHaveLength(1);
    expect(ledger.stats().rejectedBy).toEqual({ "missing-evidence": 1 });
    expect(recorded(events)).toEqual([r]);
    expect(events.since(0).some((e) => e.type === "system")).toBe(false);
  });

  it("rejects evidence that is only the agent's own claim", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [ev("De title is saai", undefined, { kind: "agent" })] }));
    expect(r).toMatchObject({ status: "rejected", rejectionCode: "missing-evidence" });
  });

  it("records an incomplete proposal as invalid, and refuses one it cannot even record", async () => {
    const { ledger, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ problem: "saai", expectedEffect: "?" }));
    expect(r).toMatchObject({ status: "rejected", rejectionCode: "invalid", problem: "saai" });
    expect(r.rejectionReason).toContain("problem");
    expect(r.rejectionReason).toContain("expectedEffect");

    await expect(ledger.propose("agt_seo", titleChange({ measureAfterDays: 0 }))).rejects.toMatchObject({
      status: 400,
      code: "invalid-change-proposal",
    });
    expect(ledger.list()).toHaveLength(1);
    expect(recorded(events)).toHaveLength(1);
  });

  it("never lets the input set ledger fields", async () => {
    const { ledger } = setup();
    const forged = { ...titleChange(), status: "kept", appliedAt: T0.toISOString(), verdict: "improved" } as ChangeProposal;
    const r = await ledger.propose("agt_seo", forged);
    expect(r.status).toBe("proposed");
    expect(r.appliedAt).toBeUndefined();
    expect(r.verdict).toBeUndefined();
  });

  it("accepts a change with evidence, schedules the measurement and starts the cooldown", async () => {
    const { ledger, scheduler, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ baseline: 1.2 }), "tsk_1");
    expect(r).toMatchObject({ status: "proposed", taskId: "tsk_1", necessity: "needed", baseline: 1.2 });

    const applied = ledger.markApplied(r.id);
    expect(applied.status).toBe("measuring");
    expect(applied.baseline).toBe(1.2);
    expect(applied.appliedAt).toBe(T0.toISOString());
    expect(applied.measureAt).toBe("2026-12-29T09:00:00.000Z");
    expect(applied.cooldownUntil).toBe("2026-12-29T09:00:00.000Z");

    expect(scheduler.jobs).toHaveLength(1);
    expect(scheduler.jobs[0]).toMatchObject({
      queue: MEASURE_QUEUE,
      kind: JOB_KIND.changeMeasure,
      runAt: applied.measureAt,
      payload: { changeId: r.id },
      agentId: "agt_seo",
    });
    expect(recorded(events).map((c) => c.status)).toEqual(["proposed", "measuring"]);

    expect(ledger.markApplied(r.id, 9)).toEqual(applied);
    expect(scheduler.jobs).toHaveLength(1);
    expect(recorded(events)).toHaveLength(2);
  });

  it("lets a baseline measured at apply time win over the proposal's", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ baseline: 1.2 }));
    expect(ledger.markApplied(r.id, 1.1).baseline).toBe(1.1);
  });

  it("refuses to apply a rejected change", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [] }));
    expect(caught(() => ledger.markApplied(r.id))).toMatchObject({ status: 409 });
    expect(caught(() => ledger.markApplied("chg_unknown"))).toMatchObject({ status: 404 });
  });

  it("refuses the same kind of change on the same resource during the cooldown unless a tool brings newer data", async () => {
    const { ledger, clock } = setup();
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(10);

    const again = await ledger.propose("agt_seo", titleChange());
    expect(again).toMatchObject({ status: "rejected", rejectionCode: "cooldown" });
    expect(again.rejectionReason).toContain("rusttijd");
    expect(again.rejectionReason).toContain("2026-12-29");

    const otherKind = await ledger.propose("agt_seo", titleChange({ kind: "page-content" }));
    expect(otherKind.status).toBe("proposed");

    const newData = await ledger.propose(
      "agt_seo",
      titleChange({ evidence: [ev("CTR /kopen na core update", "0,4%", { title: "Google Search Console", at: clock.now().toISOString() })] }),
    );
    expect(newData.status).toBe("proposed");

    clock.advanceDays(30);
    expect((await ledger.propose("agt_seo", titleChange())).status).toBe("proposed");
    expect(ledger.stats().rejectedBy.cooldown).toBe(1);
  });

  it("stores one key per page, so the cooldown holds however the agent writes the page (run 2: '/warmtepomp-kosten/:title')", async () => {
    const { ledger, clock } = setup();
    const first = await ledger.propose("agt_seo", titleChange({ resource: "site:warmtewijzer.example/warmtepomp-kosten/:title" }));
    expect(first.resource).toBe("site:warmtewijzer.example/page:/warmtepomp-kosten");
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(3);
    const again = await ledger.propose("agt_seo", titleChange({ resource: "site:warmtewijzer.example/page:/warmtepomp-kosten/" }));
    expect(again).toMatchObject({ status: "rejected", rejectionCode: "cooldown" });
    expect(ledger.list({ resource: "site:https://www.warmtewijzer.example/warmtepomp-kosten/" }).map((r) => r.id)).toEqual([again.id, first.id]);
  });

  it("gives records stored before normalisation the normalised key when it starts", async () => {
    const first = setup();
    const r = await first.ledger.propose("agt_seo", titleChange());
    first.ledger.markApplied(r.id, 1.2);
    first.db.run("UPDATE change_records SET resource = ?, json = json_set(json, '$.resource', ?) WHERE id = ?", ["site:warmtepompkopen.nl/kopen/:title", "site:warmtepompkopen.nl/kopen/:title", r.id]);
    const ledger = createChangeLedger({ db: first.db, events: first.events, createTask: first.tasks.submit, scheduler: first.scheduler, necessityCheck: needed, now: first.clock.now });
    expect(ledger.get(r.id)?.resource).toBe("site:warmtepompkopen.nl/page:/kopen");
    expect((await ledger.propose("agt_seo", titleChange())).rejectionCode).toBe("cooldown");
  });

  it("keeps the critic's verdict and reason with the proposal", async () => {
    const reason = "Het effect is onzeker; meet over 28 dagen.";
    const { ledger } = setup({ necessityCheck: async () => ({ necessity: "questionable", reason }) });
    const r = await ledger.propose("agt_seo", titleChange());
    expect(r).toMatchObject({ status: "proposed", necessity: "questionable", necessityReason: reason });
    expect(ledger.get(r.id)?.necessityReason).toBe(reason);
  });

  it("only lets tool data lift the cooldown: not the agent's claim, not other kinds, not future dates", async () => {
    const { ledger, clock } = setup();
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(10);
    const now = clock.now().toISOString();

    const attempts = [
      [...titleChange().evidence, ev("De title is nog steeds saai", undefined, { kind: "agent", at: now })],
      [ev("Artikel: CTR daalt overal", undefined, { kind: "web", url: "https://example.com", at: now })],
      [ev("CTR /kopen", "0,9%", { title: "Google Search Console", at: "2027-06-01T00:00:00.000Z" })],
    ];
    for (const evidence of attempts) {
      expect((await ledger.propose("agt_seo", titleChange({ evidence }))).rejectionCode).toBe("cooldown");
    }
    expect(ledger.stats().rejectedBy.cooldown).toBe(3);
  });

  it("doing nothing is the right answer: rejects a change the critic finds unnecessary", async () => {
    const models = new FakeModels({
      replies: {
        "openai:gpt-5.5": [{ necessity: "not-needed", reason: "CTR 6,1% op positie 3 ligt boven het gemiddelde; er is geen probleem om op te lossen." }],
      },
    });
    const { ledger, events } = setup({ models, necessityCheck: undefined });

    const r = await ledger.propose(
      "agt_seo",
      titleChange({
        problem: "Title van /kopen kan misschien nog beter",
        evidence: [ev("CTR /kopen (28 dagen)", "6,1%", { title: "Google Search Console" })],
        expectedEffect: "Iets hogere CTR",
      }),
    );

    expect(models.calls).toHaveLength(1);
    expect(models.calls[0]?.model).toBe("openai:gpt-5.5");
    expect(models.calls[0]?.system).toContain("judged on results, never on activity");
    expect(models.userText(0)).toContain("6,1%");
    expect(r).toMatchObject({ status: "rejected", rejectionCode: "not-needed", necessity: "not-needed" });
    expect(r.rejectionReason).toContain("niet nodig");
    const s = ledger.stats();
    expect(s).toMatchObject({ proposed: 1, rejected: 1, rejectedBy: { "not-needed": 1 }, applied: 0, busyRate: 1 });
    expect(events.since(0).some((e) => e.type === "system")).toBe(false);
  });

  it("warns when the necessity check could only run on the agent's own provider", async () => {
    const models = new FakeModels({
      criticRole: "anthropic:claude-haiku-5",
      replies: { "anthropic:claude-haiku-5": [{ necessity: "not-needed", reason: "Geen probleem." }] },
    });
    const agents = new FakeAgents(makeAgent({ criticModel: undefined }));
    const { ledger, events } = setup({ models, agents, necessityCheck: undefined });

    const r = await ledger.propose("agt_seo", titleChange());

    expect(r.rejectionCode).toBe("not-needed");
    expect(r.rejectionReason).toContain("dezelfde aanbieder");
    const warn = events.since(0).find((e) => e.type === "system");
    expect(warn?.type === "system" && warn.data).toMatchObject({ level: "warn", message: expect.stringContaining("claude-haiku-5") });
  });

  it("shows the critic the history of the resource", async () => {
    const models = new FakeModels({
      replies: { "openai:gpt-5.5": [{ necessity: "needed", reason: "CTR is laag" }, { necessity: "questionable", reason: "?" }] },
    });
    const { ledger, clock } = setup({ models, necessityCheck: undefined });
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(40);
    const second = await ledger.propose("agt_seo", titleChange());

    expect(models.userText(1)).toContain(first.id);
    expect(second.necessity).toBe("questionable");
    expect(ledger.list({ resource: "site:warmtepompkopen.nl/page:/kopen", status: ["proposed"] })).toHaveLength(1);
  });

  it("admits the change when the necessity check cannot run, with a warning", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [new Error("offline")] } });
    const { ledger, events } = setup({ models, necessityCheck: undefined });
    const r = await ledger.propose("agt_seo", titleChange());
    expect(r.status).toBe("proposed");
    expect(r.necessity).toBeUndefined();
    const warn = events.since(0).find((e) => e.type === "system");
    expect(warn?.type === "system" && warn.data.message).toContain("offline");
  });

  it("cannot be built without a necessity check", () => {
    const { db, events } = bus();
    expect(() => createChangeLedger({ db, events, createTask: new FakeTasks().submit } as unknown as ChangeLedgerDeps)).toThrow(/necessityCheck/);
  });
});

describe("ChangeLedger.authorize", () => {
  it("writes what the person reads in Settings.locale and what only the agent reads in the agent's language", async () => {
    let locale: "nl" | "en" = "en";
    const { ledger } = setup({ locale: () => locale });
    // agt_seo is a Dutch agent; the dashboard is in English.
    expect((await ledger.propose("agt_seo", titleChange({ evidence: [] }))).rejectionReason).toContain("no evidence");
    locale = "nl";
    expect((await ledger.propose("agt_ads", titleChange({ evidence: [], resource: "site:b.nl/page:/" }))).rejectionReason).toContain("geen bewijs");
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");
    const refused = ledger.authorize(r.id, { agentId: "agt_ads", taskId: "tsk_1" });
    expect(!refused.ok && refused.reason).toContain("another agent");
  });

  it("authorizes only the proposing agent, any time while proposed", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");

    expect(ledger.authorize(r.id, { agentId: "agt_seo", taskId: "tsk_2" })).toMatchObject({ ok: true, record: { id: r.id } });
    expect(ledger.authorize(r.id, { agentId: "agt_seo" }).ok).toBe(true);
    const other = ledger.authorize(r.id, { agentId: "agt_ads", taskId: "tsk_1" });
    expect(other.ok).toBe(false);
    expect(!other.ok && other.reason).toContain("another agent");
    expect(ledger.authorize("chg_missing", { agentId: "agt_seo" }).ok).toBe(false);
  });

  it("allows further steps of an applied change only within the same task", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");
    ledger.markApplied(r.id);

    expect(ledger.authorize(r.id, { agentId: "agt_seo", taskId: "tsk_1" }).ok).toBe(true);
    expect(ledger.authorize(r.id, { agentId: "agt_seo", taskId: "tsk_2" }).ok).toBe(false);
    expect(ledger.authorize(r.id, { agentId: "agt_seo" }).ok).toBe(false);

    await ledger.evaluate(r.id, 5);
    const done = ledger.authorize(r.id, { agentId: "agt_seo", taskId: "tsk_1" });
    expect(!done.ok && done.reason).toContain("kept");
  });

  it("refuses a rejected change", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [] }));
    expect(ledger.authorize(r.id, { agentId: "agt_seo" }).ok).toBe(false);
  });

  it("closes the cooldown race: a change applied after this proposal was made supersedes it", async () => {
    const { ledger } = setup();
    const a = await ledger.propose("agt_seo", titleChange(), "tsk_a");
    const b = await ledger.propose("agt_seo", titleChange(), "tsk_b");
    const otherKind = await ledger.propose("agt_seo", titleChange({ kind: "page-content" }));
    expect(ledger.authorize(b.id, { agentId: "agt_seo", taskId: "tsk_b" }).ok).toBe(true);

    ledger.markApplied(a.id);

    const refused = ledger.authorize(b.id, { agentId: "agt_seo", taskId: "tsk_b" });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toContain(a.id);
    expect(ledger.authorize(a.id, { agentId: "agt_seo", taskId: "tsk_a" }).ok).toBe(true);
    expect(ledger.authorize(otherKind.id, { agentId: "agt_seo" }).ok).toBe(true);
  });

  it("does not count a change applied before this proposal was made", async () => {
    const { ledger, clock } = setup();
    const a = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(a.id);
    clock.advanceDays(1);
    const b = await ledger.propose(
      "agt_seo",
      titleChange({ evidence: [ev("CTR /kopen na update", "0,2%", { at: clock.now().toISOString() })] }),
    );
    expect(b.status).toBe("proposed");
    expect(ledger.authorize(b.id, { agentId: "agt_seo" }).ok).toBe(true);
  });
});

describe("ChangeLedger.evaluate", () => {
  it("keeps a change that improved the metric, stores the lesson and publishes change.measured", async () => {
    const { ledger, memory, tasks, events, clock } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);
    clock.advanceDays(28);
    const proof = ev("CTR /kopen (28 dagen)", "3,4%", { title: "Google Search Console", at: clock.now().toISOString() });

    const done = await ledger.evaluate(r.id, 3.4, { evidence: [proof] });

    expect(done).toMatchObject({ status: "kept", verdict: "improved", result: 3.4, measuredAt: "2026-12-29T09:00:00.000Z" });
    expect(done.evidence.at(-1)).toEqual(proof);
    expect(tasks.created).toHaveLength(0);
    expect(memory.items).toHaveLength(1);
    expect(memory.items[0]?.kind).toBe("lesson");
    expect(memory.items[0]?.scope).toEqual({ level: "team", teamId: "tem_seo", agentId: "agt_seo" });
    expect(memory.items[0]?.content).toContain("werkte");
    expect(memory.writes[0]?.actor).toBe("system:council");
    expect(done.lesson).toBe(memory.items[0]?.content);
    expect(recorded(events, "change.measured")).toEqual([done]);
    expect(recorded(events).at(-1)).toEqual(done);
  });

  it("reverts a change without effect through a rollback task and remembers why", async () => {
    const { ledger, memory, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");
    ledger.markApplied(r.id, 1.2);

    const done = await ledger.evaluate(r.id, 1.21);

    expect(done).toMatchObject({ status: "reverted", verdict: "no-effect" });
    expect(tasks.created).toHaveLength(1);
    expect(done.rollbackTaskId).toBe(tasks.created[0]?.task.id);
    expect(tasks.created[0]?.assignment).toMatchObject({ toAgentId: "agt_seo", type: "change-rollback", priority: "high" });
    expect(tasks.created[0]?.assignment.text).toContain("Zet de oude title");
    expect(memory.items[0]?.content).toContain("geen meetbaar effect");

    const again = await ledger.evaluate(r.id, 5);
    expect(again.status).toBe("reverted");
    expect(tasks.created).toHaveLength(1);

    expect(ledger.stats()).toMatchObject({ applied: 1, reverted: 1, verdicts: { "no-effect": 1 }, busyRate: 1 });
  });

  it("evaluates once when two evaluations race", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    const [a, b] = await Promise.all([ledger.evaluate(r.id, 1.2), ledger.evaluate(r.id, 9)]);

    expect(a).toEqual(b);
    expect(tasks.created).toHaveLength(1);
  });

  it("uses the proposal's metric direction before guessing from the name", async () => {
    const { ledger } = setup();
    const guessed = await ledger.propose("agt_seo", titleChange({ kind: "page-content", metric: "gsc:position page=/kopen 28d" }));
    ledger.markApplied(guessed.id, 8.4);
    expect((await ledger.evaluate(guessed.id, 4.1)).verdict).toBe("improved");

    const explicit = await ledger.propose(
      "agt_seo",
      titleChange({ resource: "site:x.nl/page:/", metric: "visibility-position-score", metricDirection: "up" }),
    );
    ledger.markApplied(explicit.id, 40);
    expect((await ledger.evaluate(explicit.id, 60)).verdict).toBe("improved");
  });

  it("reverts a change that made things worse", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);
    const done = await ledger.evaluate(r.id, 0.6);
    expect(done).toMatchObject({ verdict: "worse", status: "reverted" });
    expect(tasks.created).toHaveLength(1);
  });

  it("keeps an unmeasured change as inconclusive instead of guessing, unless a baseline is supplied", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id);
    const done = await ledger.evaluate(r.id, 2.5);
    expect(done).toMatchObject({ verdict: "inconclusive", status: "kept" });
    expect(tasks.created).toHaveLength(0);

    const s = await ledger.propose("agt_seo", titleChange({ resource: "site:y.nl/page:/" }));
    ledger.markApplied(s.id);
    expect(await ledger.evaluate(s.id, 2.5, { baseline: 1.2 })).toMatchObject({ verdict: "improved", baseline: 1.2 });
  });

  it("treats a non-finite measurement as no measurement", async () => {
    const { ledger, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, Number.NaN);
    const done = await ledger.evaluate(r.id, Number.POSITIVE_INFINITY);

    expect(done.verdict).toBe("inconclusive");
    expect(done.baseline).toBeUndefined();
    expect(done.result).toBeUndefined();
    expect(ledger.get(r.id)?.result).toBeUndefined();
    expect(recorded(events).at(-1)).toMatchObject({ id: r.id, status: "kept" });
  });

  it("refuses to evaluate a change that was not applied", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    await expect(ledger.evaluate(r.id, 1)).rejects.toMatchObject({ status: 409 });
    await expect(ledger.evaluate("chg_missing", 1)).rejects.toMatchObject({ status: 404 });
  });
});

describe("the change.measure job", () => {
  it("measures and evaluates through the measure hook", async () => {
    const measured: string[] = [];
    const { ledger, scheduler } = setup({
      measure: async (rec) => {
        measured.push(rec.metric);
        return 2.9;
      },
    });
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    expect(await scheduler.run(scheduler.jobs[0]!)).toEqual({ changeId: r.id, status: "kept", verdict: "improved" });
    expect(measured).toEqual(["gsc:ctr page=/kopen 28d"]);
    const after = ledger.get(r.id)!;
    expect(after.evidence.at(-1)).toMatchObject({ value: "2.9", source: { kind: "system", ref: `change:${r.id}` } });
    expect(await scheduler.run(scheduler.jobs[0]!)).toEqual({ changeId: r.id, skipped: true });
  });

  it("hands the measuring to the agent once when there is no reading", async () => {
    const { ledger, scheduler, tasks } = setup({ measure: async () => undefined });
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    const out = await scheduler.run(scheduler.jobs[0]!);
    const again = await scheduler.run(scheduler.jobs[0]!);

    expect(tasks.created).toHaveLength(1);
    expect(tasks.created[0]?.assignment).toMatchObject({ type: "change-measure", toAgentId: "agt_seo" });
    expect(tasks.created[0]?.assignment.text).toContain("change_evaluate");
    expect(out).toEqual({ changeId: r.id, measureTaskId: tasks.created[0]?.task.id });
    expect(again).toEqual(out);
    expect(ledger.measureTask(r.id)).toBe(tasks.created[0]?.task.id);
    expect(ledger.get(r.id)?.status).toBe("measuring");
  });

  it("falls back to the agent when the measure hook fails", async () => {
    const { ledger, scheduler, tasks, events } = setup({
      measure: async () => {
        throw new Error("GSC quota");
      },
    });
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    await scheduler.run(scheduler.jobs[0]!);

    expect(tasks.created[0]?.assignment.type).toBe("change-measure");
    const warn = events.since(0).find((e) => e.type === "system");
    expect(warn?.type === "system" && warn.data.message).toContain("GSC quota");
  });

  it("works without scheduler and memory", async () => {
    const { db, events } = bus();
    const tasks = new FakeTasks();
    const ledger = createChangeLedger({ db, events, createTask: tasks.submit, necessityCheck: needed });
    const r = await ledger.propose("agt_x", titleChange());
    expect(ledger.markApplied(r.id, 1).status).toBe("applied");
    expect((await ledger.evaluate(r.id, 2)).status).toBe("kept");
  });
});

describe("council decisions", () => {
  async function withCouncil(autonomy: 0 | 3) {
    const env = setup();
    const models = new FakeModels({
      replies: { "openai:gpt-5.5": [{ strongestCounterArgument: "-", necessity: "needed", verdict: "agree" }] },
    });
    const council = createDecisionCouncil({
      db: env.db,
      events: env.events,
      models,
      agents: new FakeAgents(makeAgent({ autonomy })),
      approvals: new FakeApprovals(),
      now: env.clock.now,
    });
    const ledger = createChangeLedger({
      db: env.db,
      events: env.events,
      createTask: env.tasks.submit,
      scheduler: env.scheduler,
      necessityCheck: needed,
      decisions: council,
      now: env.clock.now,
    });
    const proposal: ProposalInput = {
      agentId: "agt_seo",
      kind: "money",
      question: "Prijs van het adviesgesprek verhogen naar 149 euro?",
      recommendation: "Verhogen naar 149 euro",
      recommendedOptionIndex: 0,
      options: [{ title: "149 euro", description: "Prijs omhoog" }],
      doNothing: { assessment: "Blijft 99 euro; agenda zit vol", isBest: false },
      evidence: [ev("Bezetting agenda", "100% (8 weken)", { title: "Calendly" })],
      confidence: 0.7,
    };
    const { decision } = await council.deliberate(proposal);
    return { ...env, ledger, council, decision };
  }
  const pricing = (decisionId?: string) =>
    titleChange({ resource: "site:x.nl/prices", kind: "pricing", metric: "omzet per week", ...(decisionId ? { decisionId } : {}) });

  it("requires an approved decision for a pricing change and marks it executed when applied", async () => {
    const { ledger, council, decision } = await withCouncil(3);
    expect(decision.status).toBe("approved");

    const without = await ledger.propose("agt_seo", pricing());
    expect(without).toMatchObject({ status: "rejected", rejectionCode: "invalid" });
    expect(without.rejectionReason).toContain("council_deliberate");
    expect((await ledger.propose("agt_seo", pricing("dec_missing"))).rejectionReason).toContain("bestaat niet");

    const r = await ledger.propose("agt_seo", pricing(decision.id));
    expect(r.status).toBe("proposed");
    ledger.markApplied(r.id);
    expect(council.get(decision.id)?.decision.status).toBe("executed");
  });

  it("refuses to carry out a decision that still waits for the person", async () => {
    const { ledger, decision } = await withCouncil(0);
    expect(decision.status).toBe("proposed");
    const r = await ledger.propose("agt_seo", pricing(decision.id));
    expect(r.rejectionCode).toBe("invalid");
    expect(r.rejectionReason).toContain("proposed");
  });

  it("does not ask for a decision for ordinary changes", async () => {
    const { ledger } = await withCouncil(3);
    expect((await ledger.propose("agt_seo", titleChange())).status).toBe("proposed");
  });
});

describe("listing and stats", () => {
  it("lists newest first with filters and a limit", async () => {
    const { ledger, clock } = setup();
    const ids: string[] = [];
    for (const resource of ["site:a.nl/page:/", "site:b.nl/page:/", "site:c.nl/page:/"]) {
      ids.push((await ledger.propose("agt_seo", titleChange({ resource }))).id);
      clock.advanceDays(1);
    }
    ids.push((await ledger.propose("agt_ads", titleChange({ resource: "site:d.nl/page:/", kind: "ads" }))).id);

    expect(ledger.list().map((r) => r.id)).toEqual([...ids].reverse());
    expect(ledger.list({ limit: 2 }).map((r) => r.id)).toEqual([ids[3], ids[2]]);
    expect(ledger.list({ agentId: "agt_ads" }).map((r) => r.id)).toEqual([ids[3]]);
    expect(ledger.list({ agentId: "agt_seo", resource: "site:a.nl/page:/" }).map((r) => r.id)).toEqual([ids[0]]);
  });

  it("computes the anti-busy metric per agent and period", async () => {
    const { ledger, clock } = setup();
    await ledger.propose("agt_seo", titleChange({ evidence: [] }));
    const kept = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(kept.id, 1.2);
    await ledger.evaluate(kept.id, 3);
    clock.advanceDays(2);
    const since = clock.now().toISOString();
    const reverted = await ledger.propose("agt_seo", titleChange({ resource: "site:b.nl/page:/" }));
    ledger.markApplied(reverted.id, 1.2);
    await ledger.evaluate(reverted.id, 1.2);
    await ledger.propose("agt_ads", titleChange({ resource: "site:c.nl/page:/", kind: "ads" }));

    expect(ledger.stats()).toEqual({
      proposed: 4,
      rejected: 1,
      rejectedBy: { "missing-evidence": 1 },
      applied: 2,
      kept: 1,
      reverted: 1,
      verdicts: { improved: 1, "no-effect": 1 },
      busyRate: 0.25,
    });
    expect(ledger.stats({ agentId: "agt_seo", since })).toMatchObject({ proposed: 1, reverted: 1, busyRate: 1 });
    expect(ledger.stats({ agentId: "agt_nobody" }).busyRate).toBeNull();
  });
});

describe("judgeEffect", () => {
  it("uses a relative threshold and the metric direction", () => {
    expect(judgeEffect(100, 104, "up", 0.05)).toBe("no-effect");
    expect(judgeEffect(100, 106, "up", 0.05)).toBe("improved");
    expect(judgeEffect(100, 90, "up", 0.05)).toBe("worse");
    expect(judgeEffect(10, 8, "down", 0.05)).toBe("improved");
    expect(judgeEffect(0, 3, "up", 0.05)).toBe("improved");
    expect(judgeEffect(0, 0, "up", 0.05)).toBe("no-effect");
    expect(judgeEffect(undefined, 3, "up", 0.05)).toBe("inconclusive");
  });
});
