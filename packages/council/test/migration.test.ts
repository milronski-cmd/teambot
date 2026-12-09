import { describe, expect, it } from "vitest";
import { createChangeLedger, createDecisionCouncil } from "../src/index.ts";
import { MIGRATIONS } from "../src/schema.ts";
import { bus, ev, FakeAgents, FakeApprovals, FakeModels, FakeTasks, makeAgent, T0, TestClock } from "./fakes.ts";

describe("migration v1 -> v2", () => {
  it("upgrades a database written by the first version and keeps working on its rows", async () => {
    const clock = new TestClock();
    const { db, events } = bus(clock);
    db.migrate("council", MIGRATIONS.slice(0, 1));
    const at = T0.toISOString();
    const applied = {
      id: "chg_old1",
      agentId: "agt_seo",
      resource: "site:a.nl/page:/",
      kind: "page-meta" as const,
      problem: "CTR is laag op /, 1,0% op positie 2",
      evidence: [ev("CTR", "1,0%")],
      expectedEffect: "CTR hoger",
      metric: "gsc:ctr page=/ 28d",
      measureAfterDays: 28,
      rollbackPlan: "Oude title terug",
      status: "kept",
      verdict: "improved",
      appliedAt: at,
      cooldownUntil: "2026-12-29T09:00:00.000Z",
      createdAt: at,
    };
    const later = { ...applied, id: "chg_old2", status: "proposed", verdict: undefined, appliedAt: undefined, cooldownUntil: undefined };
    for (const r of [applied, later]) {
      db.run(
        `INSERT INTO change_records (id, agent_id, resource, kind, status, applied_at, cooldown_until, json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.id, r.agentId, r.resource, r.kind, r.status, r.appliedAt ?? null, r.cooldownUntil ?? null, JSON.stringify(r), at, at],
      );
    }
    const decision = { id: "dec_old", proposalId: "prp_old", final: "Advies: x", contradictsUser: false, needsUserApproval: false, status: "approved", createdAt: at };
    const proposal = {
      id: "prp_old",
      agentId: "agt_seo",
      kind: "money",
      question: "Prijs Verhogen?",
      recommendation: "x",
      options: [{ title: "x", description: "x", pros: [], cons: [], evidence: [] }],
      doNothing: { assessment: "-", isBest: false },
      evidence: [],
      assumptions: [],
      confidence: 0.5,
      dataGaps: [],
      createdAt: at,
    };
    const critique = { proposalId: "prp_old", criticModel: "openai:gpt-5.5", strongestCounterArgument: "-", flawedPremises: [], missingData: [], necessity: "needed", verdict: "agree", notes: "", createdAt: at };
    db.run(
      `INSERT INTO council_decisions (id, proposal_id, agent_id, status, proposal, critique, decision, warnings, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["dec_old", "prp_old", "agt_seo", "approved", JSON.stringify(proposal), JSON.stringify(critique), JSON.stringify(decision), '["oude waarschuwing"]', at, at],
    );

    const council = createDecisionCouncil({ db, events, models: new FakeModels(), agents: new FakeAgents(makeAgent()), approvals: new FakeApprovals(), now: clock.now });
    const ledger = createChangeLedger({ db, events, createTask: new FakeTasks().submit, necessityCheck: async () => ({ necessity: "needed", reason: "-" }), now: clock.now });

    expect(db.get("SELECT kind, question_key FROM council_decisions WHERE id = 'dec_old'")).toEqual({ kind: "money", question_key: "prijs verhogen?" });
    expect(council.get("dec_old")?.decision.warnings).toEqual(["oude waarschuwing"]);
    expect(council.records({ status: ["approved"] })).toHaveLength(1);
    expect(ledger.stats()).toMatchObject({ proposed: 2, kept: 1, verdicts: { improved: 1 } });

    expect(ledger.authorize("chg_old2", { agentId: "agt_seo" }).ok).toBe(false);
    const fresh = await ledger.propose("agt_seo", { ...applied, resource: "site:b.nl/page:/", evidence: [ev("CTR", "0,8%")] }, "tsk_1");
    const rival = await ledger.propose("agt_seo", { ...applied, resource: "site:b.nl/page:/", evidence: [ev("CTR", "0,8%")] }, "tsk_2");
    expect(fresh.status).toBe("proposed");
    expect(ledger.markApplied(fresh.id).status).toBe("applied");
    expect(ledger.authorize(fresh.id, { agentId: "agt_seo", taskId: "tsk_1" }).ok).toBe(true);
    expect(ledger.authorize(rival.id, { agentId: "agt_seo", taskId: "tsk_2" }).ok).toBe(false);
  });
});
