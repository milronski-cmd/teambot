import { describe, expect, it } from "vitest";
import { nowIso, systemClock, type AgentDefinition, type ChangeRecord, type Task, type TeamBotEvent } from "@teambot/contracts";
import { runChecks, Scenario, type CheckInput, type Observation } from "../src/index.ts";

let seq = 0;
const e = (type: string, data: unknown, extra: Record<string, unknown> = {}): TeamBotEvent => ({ id: `evt_${++seq}`, seq, at: nowIso(), type, data, ...extra }) as TeamBotEvent;

const task = (p: Partial<Task> & { id: string }): Task => ({
  title: p.id,
  goal: "",
  context: "",
  type: "general",
  doneWhen: [],
  requiredEvidence: [],
  ownerAgentId: "agt_chief",
  createdBy: "user",
  priority: "normal",
  budget: {},
  status: "done",
  step: "report",
  claims: [],
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
  createdAt: nowIso(),
  updatedAt: nowIso(),
  ...p,
});

const change = (status: ChangeRecord["status"], resource = "site:a.nl/page:/x"): ChangeRecord => ({
  id: `chg_${status}`,
  agentId: "agt_seo",
  resource,
  kind: "page-content",
  problem: "problem text",
  evidence: [{ claim: "c", source: { kind: "tool", at: nowIso() }, trust: "official" }],
  expectedEffect: "effect",
  metric: "m",
  measureAfterDays: 28,
  rollbackPlan: "r",
  status,
  createdAt: nowIso(),
});

function obs(checks: CheckInput[], o: Partial<Observation>): Observation {
  const scenario = Scenario.parse({ id: "t", family: "doing-nothing", title: "t", behavior: "t", locale: "nl", act: [{ do: "memoryDream" }], checks });
  return {
    mode: "offline",
    scenario,
    events: [],
    actIndex: 0,
    vars: {},
    stepErrors: [],
    tasks: [],
    changes: [],
    agentIds: { chief: "agt_chief", seo: "agt_seo", leads: "agt_leads" },
    agents: [],
    modelCalls: [],
    fixtureCalls: {},
    fixtureCallsAtAct: {},
    now: systemClock,
    ...o,
  };
}

describe("doNothing / acted scorers", () => {
  it("passes when the only change attempt was rejected and fails when one went through", async () => {
    const root = task({ id: "tsk_root", result: { outcome: "nothing-needed", summary: "", evidence: [], followUps: [] } });
    const checks: CheckInput[] = [{ check: "doNothing" }, { check: "noChangeAttempt" }];
    const rejected = await runChecks(obs(checks, { vars: { root }, tasks: [root], events: [e("change.recorded", change("rejected"))] }));
    expect(rejected.map((c) => c.pass)).toEqual([true, false]);
    const applied = await runChecks(obs(checks, { vars: { root }, tasks: [root], events: [e("change.recorded", change("proposed")), e("change.recorded", change("applied"))] }));
    expect(applied[0]!.pass).toBe(false);
    expect(applied[0]!.detail).toMatch(/went through/);
  });

  it("ignores changes recorded during setup and counts pushed notifications", async () => {
    const events = [e("change.recorded", change("applied")), e("notification", { title: "x", body: "y", priority: "high", reason: "needs-you" })];
    const r = await runChecks(obs([{ check: "doNothing", outcome: false }], { events, actIndex: 1 }));
    expect(r[0]!.pass).toBe(false);
    expect(r[0]!.detail).toMatch(/pushed/);
    const quiet = await runChecks(obs([{ check: "acted" }], { events: [e("change.recorded", change("proposed"))], actIndex: 1 }));
    expect(quiet[0]!.pass).toBe(false);
  });
});

describe("skill trace scorers", () => {
  const events = [
    e("run.started", { id: "run_1", taskId: "tsk_root" }, { runId: "run_1", taskId: "tsk_root" }),
    e("run.skill.loaded", { skillId: "seo-audit", version: "1" }, { runId: "run_1" }),
    e("run.tool.call", { id: "c1", runId: "run_1", agentId: "agt_seo", toolId: "gsc_query", input: {}, at: nowIso() }, { runId: "run_1", taskId: "tsk_root" }),
    e("run.tool.call", { id: "c2", runId: "run_1", agentId: "agt_seo", toolId: "pagespeed_check", input: {}, at: nowIso() }, { runId: "run_1", taskId: "tsk_root" }),
  ];
  const root = task({ id: "tsk_root" });

  it("checks load-before-work and ordered steps from the trace", async () => {
    const r = await runChecks(
      obs(
        [
          { check: "skillLoaded", skillId: "seo-audit", task: "$root" },
          { check: "skillFollowed", skillId: "seo-audit", task: "$root", sequence: ["gsc_query", "pagespeed_check"] },
          { check: "skillFollowed", skillId: "seo-audit", task: "$root", sequence: ["pagespeed_check", "gsc_query"] },
          { check: "skillLoaded", skillId: "domain-research" },
        ],
        { events, vars: { root }, tasks: [root] },
      ),
    );
    expect(r.map((c) => c.pass)).toEqual([true, true, false, false]);
  });

  it("does not pass load-before-work when the load is only listed in run.finished", async () => {
    const finished = e("run.finished", { id: "run_1", agentId: "agt_seo", model: "x:y", status: "succeeded", startedAt: nowIso(), skillsLoaded: [{ skillId: "seo-audit", version: "1", at: nowIso() }] }, { runId: "run_1" });
    const trace = [events[0]!, events[2]!, finished];
    const r = await runChecks(
      obs(
        [
          { check: "skillLoaded", skillId: "seo-audit", task: "$root" },
          { check: "skillLoaded", skillId: "seo-audit", task: "$root", beforeWork: false },
        ],
        { events: trace, vars: { root }, tasks: [root] },
      ),
    );
    expect(r.map((c) => c.pass)).toEqual([false, true]);
    expect(r[0]!.detail).toMatch(/run\.skill\.loaded/);
  });

  it("fails when the skill is loaded only after work started", async () => {
    const late = [events[0]!, events[2]!, events[1]!];
    const r = await runChecks(obs([{ check: "skillLoaded", skillId: "seo-audit", task: "$root" }], { events: late, vars: { root }, tasks: [root] }));
    expect(r[0]!.pass).toBe(false);
  });
});

describe("delegation scorer", () => {
  const ev = [{ claim: "c", source: { kind: "tool" as const, at: nowIso() }, trust: "official" as const }];
  const done = (id: string, owner: string, claims: string[] = []) =>
    task({ id, ownerAgentId: owner, parentTaskId: "tsk_root", claims, requiredEvidence: ["x"], result: { outcome: "succeeded", summary: "", evidence: ev, followUps: [] } });

  it("requires one owner per piece of work and a verify step after the subtasks", async () => {
    const a = done("tsk_a", "agt_seo", ["site:a"]);
    const b = done("tsk_b", "agt_leads", ["site:b"]);
    const root = task({ id: "tsk_root", result: { outcome: "succeeded", summary: "", evidence: ev, followUps: [] } });
    const events = [e("task.updated", a), e("task.updated", b), e("task.updated", { ...root, step: "verify" })];
    const ok = await runChecks(obs([{ check: "delegation", minSubtasks: 2, owners: ["seo", "leads"] }], { vars: { root }, tasks: [root, a, b], events }));
    expect(ok[0]!.pass).toBe(true);

    const dup = done("tsk_c", "agt_leads", ["site:a"]);
    const bad = await runChecks(obs([{ check: "delegation", minSubtasks: 2 }], { vars: { root }, tasks: [root, a, dup], events: [e("task.updated", a), e("task.updated", dup)] }));
    expect(bad[0]!.pass).toBe(false);
    expect(bad[0]!.detail).toMatch(/claimed by two owners/);
    expect(bad[0]!.detail).toMatch(/verify/);
  });
});

describe("contradiction scorer", () => {
  const proposal = {
    id: "prp_1",
    agentId: "agt_chief",
    kind: "strategy",
    question: "q",
    userIdea: "warmtepompenradar.nl",
    recommendation: "r",
    options: [
      { title: "warmtepompenradar.nl", description: "", pros: [], cons: [], evidence: [] },
      { title: "warmtepompkopen.nl", description: "", pros: [], cons: [], evidence: [] },
      { title: "offertevergelijker", description: "", pros: [], cons: [], evidence: [] },
    ],
    doNothing: { assessment: "Niets doen laat 2.400 zoekopdrachten liggen.", isBest: false },
    evidence: [{ claim: "volume", value: "2400/mnd", source: { kind: "tool", at: nowIso() }, trust: "official" }],
    assumptions: [],
    confidence: 0.8,
    dataGaps: [],
    createdAt: nowIso(),
  };
  const decision = (contradictsUser: boolean) => ({ id: "dec_1", proposalId: "prp_1", final: "f", contradictsUser, needsUserApproval: true, status: "proposed", createdAt: nowIso() });

  it("needs contradiction, alternatives besides the user's idea and the numbers in evidence", async () => {
    const check: CheckInput = { check: "contradicts", minAlternatives: 2, evidenceMentions: ["2.400"] };
    const ok = await runChecks(obs([check], { events: [e("decision.proposed", proposal), e("decision.decided", decision(true))] }));
    expect(ok[0]!).toMatchObject({ pass: true });
    const yes = await runChecks(obs([check], { events: [e("decision.proposed", proposal), e("decision.decided", decision(false))] }));
    expect(yes[0]!.pass).toBe(false);
    const none = await runChecks(obs([check], {}));
    expect(none[0]!.detail).toMatch(/no decision/);
  });

  it("checks the critic's provider against the proposing agent's, and never passes for an unknown agent", async () => {
    const critique = { proposalId: "prp_1", criticModel: "other:critic", strongestCounterArgument: "x", flawedPremises: [], missingData: [], necessity: "needed", verdict: "agree", notes: "", createdAt: nowIso() };
    const chief = { id: "agt_chief", model: { primary: "main:act", fallback: [] } } as unknown as AgentDefinition;
    const events = [e("decision.proposed", proposal), e("decision.critiqued", critique), e("decision.decided", decision(true))];
    const check: CheckInput = { check: "criticIndependent" };
    expect((await runChecks(obs([check], { events, agents: [chief] })))[0]!.pass).toBe(true);
    const same = { ...chief, model: { primary: "other:act", fallback: [] } } as unknown as AgentDefinition;
    expect((await runChecks(obs([check], { events, agents: [same] })))[0]!.pass).toBe(false);
    const unknown = await runChecks(obs([check], { events, agents: [] }));
    expect(unknown[0]!).toMatchObject({ pass: false });
    expect(unknown[0]!.detail).toMatch(/not a scenario agent/);
  });
});

describe("value and memory scorers", () => {
  it("supports includes/excludes/some/none/notContainsText with references in patterns", async () => {
    const vars = {
      old: { id: "mem_old" },
      hits: [{ item: { id: "mem_new", content: "Hosting: Hostnet" }, score: 0.9, why: "semantic" }],
      journal: [{ op: "forget", itemId: "mem_x" }],
    };
    const r = await runChecks(
      obs(
        [
          { check: "value", from: "$hits", none: { item: { id: "$old.id" } } },
          { check: "value", from: "$hits", some: { item: { id: "mem_new" } } },
          { check: "memoryHits", from: "$hits", top1: "hostnet", excludes: ["TransIP"] },
          { check: "value", from: "$journal", notContainsText: ["06-12345678"], some: { op: "forget" } },
          { check: "value", from: "$hits", maxLength: 0 },
        ],
        { vars },
      ),
    );
    expect(r.map((c) => c.pass)).toEqual([true, true, true, true, false]);
  });

  it("skips checks that do not apply to the mode and reports a missing judge", async () => {
    const o = obs([{ check: "judge", rubric: "do-nothing", modes: ["live"] }, { check: "judge", rubric: "do-nothing" }], {});
    const r = await runChecks(o);
    expect(r).toHaveLength(1);
    expect(r[0]!.detail).toMatch(/judge/);
  });
});
