import type { ChangeProposal } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createChangeLedger, judgeEffect, MEASURE_JOB_KIND, type ChangeLedgerDeps } from "../src/index.ts";
import { bus, Clock, ev, FakeAgents, FakeMemory, FakeModels, FakeScheduler, FakeTasks, makeAgent, T0 } from "./fakes.ts";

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

function setup(over: Partial<ChangeLedgerDeps> = {}) {
  const { db, events } = bus();
  const clock = new Clock();
  const tasks = new FakeTasks();
  const scheduler = new FakeScheduler();
  const memory = new FakeMemory();
  const agents = new FakeAgents(makeAgent({ teamId: "tem_seo" }));
  const ledger = createChangeLedger({
    db,
    events,
    createTask: tasks.submit,
    scheduler,
    memory,
    agents,
    now: clock.now,
    ...over,
  });
  return { db, events, clock, tasks, scheduler, memory, agents, ledger };
}

describe("ChangeLedger.propose", () => {
  it("rejects a change without evidence and still records it", async () => {
    const { ledger, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [] }));

    expect(r.status).toBe("rejected");
    expect(r.rejectionReason).toContain("geen bewijs");
    expect(ledger.list({ status: ["rejected"] })).toHaveLength(1);
    expect(ledger.stats().rejectedMissingEvidence).toBe(1);
    expect(events.since(0).some((e) => e.type === "system")).toBe(true);
  });

  it("rejects evidence that is only the agent's own claim", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ evidence: [ev("De title is saai", undefined, { kind: "agent" })] }));
    expect(r.status).toBe("rejected");
    expect(ledger.stats().rejectedMissingEvidence).toBe(1);
  });

  it("rejects an incomplete proposal", async () => {
    const { ledger } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ problem: "saai", measureAfterDays: 0 }));
    expect(r.status).toBe("rejected");
    expect(r.rejectionReason).toContain("problem");
    expect(ledger.stats().rejectedInvalid).toBe(1);
  });

  it("accepts a change with evidence, schedules the measurement and starts the cooldown", async () => {
    const { ledger, scheduler, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");
    expect(r.status).toBe("proposed");
    expect(r.taskId).toBe("tsk_1");

    const applied = ledger.markApplied(r.id, 1.2);
    expect(applied.status).toBe("measuring");
    expect(applied.baseline).toBe(1.2);
    expect(applied.appliedAt).toBe(T0.toISOString());
    expect(applied.measureAt).toBe("2026-12-29T09:00:00.000Z");
    expect(applied.cooldownUntil).toBe("2026-12-29T09:00:00.000Z");

    expect(scheduler.jobs).toHaveLength(1);
    expect(scheduler.jobs[0]?.kind).toBe(MEASURE_JOB_KIND);
    expect(scheduler.jobs[0]?.runAt).toBe(applied.measureAt);
    expect(scheduler.jobs[0]?.payload).toEqual({ changeId: r.id });

    expect(events.since(0).filter((e) => e.type === "change.recorded")).toHaveLength(2);
    expect(() => ledger.markApplied(r.id)).toThrow(/only proposed/);
  });

  it("refuses the same kind of change on the same resource during the cooldown unless there is newer data", async () => {
    const { ledger, clock } = setup();
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(10);

    const again = await ledger.propose("agt_seo", titleChange());
    expect(again.status).toBe("rejected");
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
    expect(ledger.stats().rejectedCooldown).toBe(1);
  });

  it("does not let the agent's own claim or future-dated evidence lift the cooldown", async () => {
    const { ledger, clock } = setup();
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(10);

    const ownClaim = await ledger.propose(
      "agt_seo",
      titleChange({
        evidence: [...titleChange().evidence, ev("De title is nog steeds saai", undefined, { kind: "agent", at: clock.now().toISOString() })],
      }),
    );
    expect(ownClaim.status).toBe("rejected");

    const futureDated = await ledger.propose(
      "agt_seo",
      titleChange({ evidence: [ev("CTR /kopen", "0,9%", { title: "Google Search Console", at: "2027-06-01T00:00:00.000Z" })] }),
    );
    expect(futureDated.status).toBe("rejected");
    expect(ledger.stats().rejectedCooldown).toBe(2);
  });

  it("doing nothing is the right answer: rejects a change the critic finds unnecessary", async () => {
    const models = new FakeModels({
      replies: {
        "openai:gpt-5.5": [
          {
            necessity: "not-needed",
            reason: "CTR 6,1% op positie 3 ligt boven het gemiddelde; er is geen probleem om op te lossen.",
          },
        ],
      },
    });
    const { ledger } = setup({ models });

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
    expect(r.status).toBe("rejected");
    expect(r.rejectionReason).toContain("niet nodig");
    const s = ledger.stats();
    expect(s.rejectedAsUnnecessary).toBe(1);
    expect(s.applied).toBe(0);
    expect(s.busyRate).toBe(1);
  });

  it("shows the critic the history of the resource", async () => {
    const models = new FakeModels({
      replies: { "openai:gpt-5.5": [{ necessity: "needed", reason: "CTR is laag" }, { necessity: "questionable", reason: "?" }] },
    });
    const { ledger, clock } = setup({ models });
    const first = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(40);
    await ledger.propose("agt_seo", titleChange());

    expect(models.userText(1)).toContain(first.id);
    expect(ledger.list({ resource: "site:warmtepompkopen.nl/page:/kopen", status: ["proposed"] })).toHaveLength(1);
  });

  it("admits the change when the necessity check cannot run, with a warning", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [new Error("offline")] } });
    const { ledger, events } = setup({ models });
    const r = await ledger.propose("agt_seo", titleChange());
    expect(r.status).toBe("proposed");
    const warn = events.since(0).find((e) => e.type === "system");
    expect(warn?.type === "system" && warn.data.message).toContain("offline");
  });
});

describe("ChangeLedger.evaluate", () => {
  it("keeps a change that improved the metric and stores the lesson", async () => {
    const { ledger, memory, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    const done = await ledger.evaluate(r.id, 3.4);

    expect(done.status).toBe("kept");
    expect(done.verdict).toBe("improved");
    expect(done.result).toBe(3.4);
    expect(tasks.created).toHaveLength(0);
    expect(memory.items).toHaveLength(1);
    expect(memory.items[0]?.kind).toBe("lesson");
    expect(memory.items[0]?.scope).toEqual({ level: "team", teamId: "tem_seo", agentId: "agt_seo" });
    expect(memory.items[0]?.content).toContain("werkte");
    expect(done.lesson).toBe(memory.items[0]?.content);
  });

  it("reverts a change without effect through a rollback task and remembers why", async () => {
    const { ledger, memory, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange(), "tsk_1");
    ledger.markApplied(r.id, 1.2);

    const done = await ledger.evaluate(r.id, 1.21);

    expect(done.status).toBe("reverted");
    expect(done.verdict).toBe("no-effect");
    expect(tasks.created).toHaveLength(1);
    expect(tasks.created[0]?.assignment.toAgentId).toBe("agt_seo");
    expect(tasks.created[0]?.assignment.type).toBe("change-rollback");
    expect(tasks.created[0]?.assignment.text).toContain("Zet de oude title");
    expect(memory.items[0]?.content).toContain("geen meetbaar effect");

    const again = await ledger.evaluate(r.id, 5);
    expect(again.status).toBe("reverted");
    expect(tasks.created).toHaveLength(1);

    const s = ledger.stats();
    expect(s.applied).toBe(1);
    expect(s.reverted).toBe(1);
    expect(s.revertedNoEffect).toBe(1);
    expect(s.busyRate).toBe(1);
  });

  it("knows that a lower position is better", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange({ kind: "page-content", metric: "gsc:position page=/kopen 28d" }));
    ledger.markApplied(r.id, 8.4);
    const done = await ledger.evaluate(r.id, 4.1);
    expect(done.verdict).toBe("improved");
    expect(tasks.created).toHaveLength(0);
  });

  it("reverts a change that made things worse", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);
    const done = await ledger.evaluate(r.id, 0.6);
    expect(done.verdict).toBe("worse");
    expect(done.status).toBe("reverted");
    expect(tasks.created).toHaveLength(1);
  });

  it("keeps an unmeasured change as inconclusive instead of guessing", async () => {
    const { ledger, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id);
    const done = await ledger.evaluate(r.id, 2.5);
    expect(done.verdict).toBe("inconclusive");
    expect(done.status).toBe("kept");
    expect(tasks.created).toHaveLength(0);
  });

  it("treats a non-finite measurement as no measurement", async () => {
    const { ledger, events } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, Number.NaN);
    const done = await ledger.evaluate(r.id, Number.POSITIVE_INFINITY);

    expect(done.verdict).toBe("inconclusive");
    expect(done.baseline).toBeUndefined();
    expect(done.result).toBeUndefined();
    const stored = ledger.get(r.id)!;
    expect(stored.result).toBeUndefined();
    expect(events.since(0).filter((e) => e.type === "change.recorded").at(-1)?.data).toMatchObject({ id: r.id, status: "kept" });
  });

  it("measures and evaluates from the scheduled job", async () => {
    const measured: string[] = [];
    const { ledger, scheduler } = setup({
      measure: async (rec) => {
        measured.push(rec.metric);
        return 2.9;
      },
    });
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    await scheduler.run(scheduler.jobs[0]!);

    expect(measured).toEqual(["gsc:ctr page=/kopen 28d"]);
    expect(ledger.get(r.id)?.status).toBe("kept");
    expect(await scheduler.run(scheduler.jobs[0]!)).toEqual({ skipped: true });
  });

  it("hands the measuring to the agent when no measure function is wired", async () => {
    const { ledger, scheduler, tasks } = setup();
    const r = await ledger.propose("agt_seo", titleChange());
    ledger.markApplied(r.id, 1.2);

    const out = await scheduler.run(scheduler.jobs[0]!);

    expect(tasks.created[0]?.assignment.type).toBe("change-measure");
    expect(out).toEqual({ measureTaskId: tasks.created[0]?.task.id });
    expect(ledger.get(r.id)?.status).toBe("measuring");
  });

  it("works without scheduler and memory", async () => {
    const { db, events } = bus();
    const tasks = new FakeTasks();
    const ledger = createChangeLedger({ db, events, createTask: tasks.submit });
    const r = await ledger.propose("agt_x", titleChange());
    expect(ledger.markApplied(r.id, 1).status).toBe("applied");
    expect((await ledger.evaluate(r.id, 2)).status).toBe("kept");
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
