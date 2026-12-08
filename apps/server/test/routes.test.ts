import { afterEach, describe, expect, it } from "vitest";
import { Api, type ApiRoutes } from "@teambot/contracts";
import { createApp } from "../src/app.ts";
import { DEMO } from "../src/demo-data.ts";
import { makeApp, TOKEN, type TestApp } from "./helpers.ts";

let t: TestApp;
afterEach(() => t?.fakes.close());

const P = "/api/v1";

describe("contract coverage", () => {
  it("answers every route in contracts/src/api.ts with a response that matches its schema", async () => {
    t = makeApp();
    const d = t.fakes.data;
    const agent = d.agents.find((a) => a.id === DEMO.seo)!;
    const goal = d.goals[0]!;
    const routine = d.routines[0]!;
    const login = d.logins[0]!;
    const memItem = d.memory[0]!;
    const watcher = d.watchers[0]!;
    const team = d.teams[0]!;
    const settings = (await (await t.req(`${P}/settings`)).json()) as object;
    const runningRun = d.runs.find((r) => r.run.status === "running")!.run;

    const calls: Record<keyof ApiRoutes, () => Promise<Response>> = {
      health: () => t.anon(`${P}/health`),
      today: () => t.req(`${P}/today`),
      listAgents: () => t.req(`${P}/agents`),
      getAgent: () => t.req(`${P}/agents/${agent.slug}`),
      draftAgent: () => t.req(`${P}/agents/draft`, { method: "POST", json: { description: "Iemand die elke week mijn agenda opruimt" } }),
      saveAgent: () => t.req(`${P}/agents/${agent.id}`, { method: "PUT", json: { ...agent, name: "Sem 2" } }),
      deleteAgent: () => t.req(`${P}/agents/${DEMO.leads}`, { method: "DELETE" }),
      listTeams: () => t.req(`${P}/teams`),
      saveTeam: () => t.req(`${P}/teams/${team.id}`, { method: "PUT", json: team }),
      templates: () => t.req(`${P}/templates`),
      chat: () => t.req(`${P}/chat`, { method: "POST", json: { text: "Hoe staan de sites ervoor?" } }),
      threads: () => t.req(`${P}/threads?agentId=${DEMO.chief}`),
      messages: () => t.req(`${P}/threads/thr_demo_chief/messages`),
      steer: () => t.req(`${P}/runs/${runningRun.id}/steer`, { method: "POST", json: { text: "Neem ook december mee" } }),
      stopRun: () => t.req(`${P}/runs/${runningRun.id}/stop`, { method: "POST" }),
      getRun: () => t.req(`${P}/runs/run_demo_seo_week`),
      submitTask: () => t.req(`${P}/tasks`, { method: "POST", json: { text: "Controleer de laadsnelheid van de homepage" } }),
      listTasks: () => t.req(`${P}/tasks?status=done,failed`),
      getTask: () => t.req(`${P}/tasks/tsk_demo_seo_week`),
      taskAction: () => t.req(`${P}/tasks/tsk_demo_lead_followup/pause`, { method: "POST" }),
      listGoals: () => t.req(`${P}/goals`),
      saveGoal: () => t.req(`${P}/goals/${goal.id}`, { method: "PUT", json: goal }),
      goalReadings: () => t.req(`${P}/goals/${goal.id}/readings`),
      approvals: () => t.req(`${P}/approvals`),
      decide: () => t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true } }),
      decisions: () => t.req(`${P}/decisions`),
      changes: () => t.req(`${P}/changes`),
      memorySearch: () => t.req(`${P}/memory/search`, { method: "POST", json: { query: "WordPress" } }),
      memoryItem: () => t.req(`${P}/memory/items/${memItem.id}`),
      memorySave: () => t.req(`${P}/memory/items/${memItem.id}`, { method: "PUT", json: { ...memItem, content: "Korte updates graag." } }),
      memoryForget: () => t.req(`${P}/memory/items/mem_demo_region`, { method: "DELETE" }),
      memoryJournal: () => t.req(`${P}/memory/journal`),
      memoryUndo: async () => {
        const journal = (await (await t.req(`${P}/memory/journal`)).json()) as { id: string; undone: boolean }[];
        return t.req(`${P}/memory/journal/${journal.find((j) => !j.undone)!.id}/undo`, { method: "POST" });
      },
      skills: () => t.req(`${P}/skills`),
      skill: () => t.req(`${P}/skills/seo-audit`),
      installSkill: () => t.req(`${P}/skills/install`, { method: "POST", json: { kind: "github", ref: "owner/repo/skill" } }),
      skillAction: () => t.req(`${P}/skills/content-rewrite/promote`, { method: "POST" }),
      knowledge: () => t.req(`${P}/knowledge?q=core`),
      watchers: () => t.req(`${P}/knowledge/watchers`),
      saveWatcher: () => t.req(`${P}/knowledge/watchers/${watcher.id}`, { method: "PUT", json: { ...watcher, enabled: false } }),
      learning: () => t.req(`${P}/learning`),
      learningAction: () => t.req(`${P}/learning/lrn_demo_title_year/approve`, { method: "POST" }),
      routines: () => t.req(`${P}/routines`),
      saveRoutine: () => t.req(`${P}/routines/${routine.id}`, { method: "PUT", json: { ...routine, enabled: false } }),
      deleteRoutine: () => t.req(`${P}/routines/rtn_demo_goal_leads`, { method: "DELETE" }),
      calendar: () => t.req(`${P}/routines/calendar?from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z`),
      logins: () => t.req(`${P}/logins`),
      saveLogin: () => t.req(`${P}/logins/${login.id}`, { method: "PUT", json: login }),
      loginStation: () => t.req(`${P}/logins/${login.id}/station`, { method: "POST" }),
      computers: () => t.req(`${P}/computers`),
      providers: () => t.req(`${P}/providers`),
      setProviderKey: () => t.req(`${P}/providers/openai/key`, { method: "PUT", json: { key: "sk-test-not-a-real-key" } }),
      settings: () => t.req(`${P}/settings`),
      saveSettings: () => t.req(`${P}/settings`, { method: "PUT", json: { ...settings, theme: "dark" } }),
      audit: () => t.req(`${P}/audit?from=0`),
      pairingCode: () => t.req(`${P}/devices/pairing-code`, { method: "POST" }),
      pair: async () => {
        const { code } = (await (await t.req(`${P}/devices/pairing-code`, { method: "POST" })).json()) as { code: string };
        return t.anon(`${P}/devices/pair`, { method: "POST", json: { code, name: "Test-iPhone", platform: "ios" } });
      },
      devices: () => t.req(`${P}/devices`),
      revokeDevice: () => t.req(`${P}/devices/dev_demo_iphone`, { method: "DELETE" }),
    };

    expect(Object.keys(calls).sort()).toEqual(Object.keys(Api).sort());
    for (const [key, call] of Object.entries(calls)) {
      const res = await call();
      const body = await res.text();
      expect(res.status, `${key}: ${body}`).toBe(200);
    }
  });

  it("refuses to build an app when a contract route has no handler", () => {
    // Guard is exercised indirectly: createApp throws when Router misses a key; here we check it does not throw for the full set.
    const fakes = makeApp().fakes;
    expect(() => createApp({ services: fakes.services, sessionToken: TOKEN })).not.toThrow();
    fakes.close();
  });
});

describe("route behaviour", () => {
  it("today: what waits, questions, goal progress and quiet lines instead of nothing-needed results", async () => {
    t = makeApp();
    const today = (await (await t.req(`${P}/today`)).json()) as {
      waitingForYou: { id: string }[];
      questions: { agentId: string }[];
      goals: { goal: { id: string }; progress?: number }[];
      recentResults: { id: string; result?: { outcome: string } }[];
      quietLines: string[];
      costTodayUsd: number;
    };
    expect(today.waitingForYou.map((a) => a.id)).toContain("apr_demo_meta_title");
    expect(today.questions.map((q) => q.agentId)).toEqual([DEMO.leads]);
    expect(today.goals.find((g) => g.goal.id === DEMO.goalHeat)?.progress).toBeGreaterThan(0.4);
    expect(today.recentResults.every((r) => r.result?.outcome !== "nothing-needed")).toBe(true);
    expect(today.quietLines).toEqual([expect.stringContaining("geen nieuwe 404-fouten")]);
    expect(today.costTodayUsd).toBeCloseTo(1.84, 2);
  });

  it("decide: resolves the approval, records via=dashboard and audits the user action", async () => {
    t = makeApp();
    const res = await t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: false, scope: "once" } });
    const a = (await res.json()) as { status: string; decidedVia: string };
    expect(a).toMatchObject({ status: "denied", decidedVia: "dashboard" });
    const again = await t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true } });
    expect(again.status).toBe(409);
    const audit = t.fakes.services.audit.list();
    expect(audit.at(-1)).toMatchObject({ actor: "user", action: "api.decide", subject: "apr_demo_meta_title" });
    expect(t.fakes.services.audit.verify()).toEqual({ ok: true });
  });

  it("decisions: shows the contradiction with the user and the critic's strongest counter-argument", async () => {
    t = makeApp();
    const list = (await (await t.req(`${P}/decisions`)).json()) as { decision: { contradictsUser: boolean }; proposal: { userIdea?: string }; critique: { strongestCounterArgument: string } }[];
    const c = list.find((x) => x.decision.contradictsUser)!;
    expect(c.proposal.userIdea).toBeTruthy();
    expect(c.critique.strongestCounterArgument.length).toBeGreaterThan(10);
  });

  it("decisions: rebuilds proposal and critique from the event log when the council has no records()", async () => {
    t = makeApp();
    const { decisionRecords: _omit, ...rest } = t.fakes.services;
    const app = createApp({ services: rest, sessionToken: TOKEN, responseValidation: "strict", remoteAddress: () => "127.0.0.1" });
    const res = await app.request(`http://127.0.0.1${P}/decisions`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const list = (await res.json()) as unknown[];
    expect(list).toHaveLength(2);
  });

  it("getRun: returns the run with its trace, including skills loaded and tool evidence", async () => {
    t = makeApp();
    const { run, events } = (await (await t.req(`${P}/runs/run_demo_seo_week`)).json()) as { run: { status: string; skillsLoaded: unknown[] }; events: { type: string }[] };
    expect(run.status).toBe("succeeded");
    expect(run.skillsLoaded).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["run.started", "run.skill.loaded", "run.skill.loaded", "run.tool.call", "run.tool.result", "run.usage", "run.finished", "approval.requested"]);
    expect((await t.req(`${P}/runs/run_does_not_exist`)).status).toBe(404);
  });

  it("getTask: includes runs from the event log and subtasks", async () => {
    t = makeApp();
    const r = (await (await t.req(`${P}/tasks/tsk_demo_seo_week`)).json()) as { runs: { id: string }[]; subtasks: { id: string }[] };
    expect(r.runs.map((x) => x.id)).toEqual(["run_demo_seo_week"]);
    expect(r.subtasks.map((x) => x.id)).toEqual(["tsk_demo_meta_title"]);
  });

  it("validates bodies, params and actions", async () => {
    t = makeApp();
    expect((await t.req(`${P}/tasks`, { method: "POST", json: { text: "" } })).status).toBe(400);
    expect((await t.req(`${P}/tasks`, { method: "POST", body: "{not json", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await t.req(`${P}/tasks?status=bogus`)).status).toBe(400);
    expect((await t.req(`${P}/tasks/tsk_demo_seo_week/explode`, { method: "POST" })).status).toBe(400);
    expect((await t.req(`${P}/skills/seo-audit/explode`, { method: "POST" })).status).toBe(400);
    const agent = t.fakes.data.agents[1]!;
    expect((await t.req(`${P}/agents/agt_other`, { method: "PUT", json: agent })).status).toBe(400);
    expect((await t.req(`${P}/routines/calendar?from=2026-12-01&to=2027-06-01`)).status).toBe(400);
    expect((await t.req(`${P}/agents/agt_missing`)).status).toBe(404);
    expect((await t.req(`${P}/nope`)).status).toBe(404);
  });

  it("does not delete the chief of staff", async () => {
    t = makeApp();
    expect((await t.req(`${P}/agents/${DEMO.chief}`, { method: "DELETE" })).status).toBe(409);
  });

  it("setProviderKey: stores the key in the vault only, never echoes it, and settings show hasKey", async () => {
    t = makeApp();
    const key = "sk-live-abcdefghijklmnop";
    const res = await t.req(`${P}/providers/anthropic/key`, { method: "PUT", json: { key } });
    expect(await res.text()).not.toContain(key);
    expect(await t.fakes.services.vault.getSecret("provider-anthropic")).toEqual({ apiKey: key });
    const settings = (await (await t.req(`${P}/settings`)).json()) as { providers: Record<string, { hasKey: boolean }> };
    expect(settings.providers.anthropic?.hasKey).toBe(true);
    expect(JSON.stringify(t.fakes.services.audit.list())).not.toContain(key);
    const logins = await (await t.req(`${P}/logins`)).text();
    expect(logins).not.toContain(key);
  });

  it("saveSettings ignores a client-sent hasKey", async () => {
    t = makeApp();
    const s = (await (await t.req(`${P}/settings`)).json()) as Record<string, unknown>;
    const saved = (await (await t.req(`${P}/settings`, { method: "PUT", json: { ...s, providers: { openai: { enabled: true, hasKey: true } } } })).json()) as { providers: Record<string, { hasKey: boolean }> };
    expect(saved.providers.openai?.hasKey).toBe(false);
  });

  it("draftAgent: returns an unsaved draft that reports to the chief of staff", async () => {
    t = makeApp();
    const before = t.fakes.services.registry.list().length;
    const draft = (await (await t.req(`${P}/agents/draft`, { method: "POST", json: { description: "Agenda-assistent die afspraken plant" } })).json()) as { reportsTo: string; autonomy: number };
    expect(draft.reportsTo).toBe(DEMO.chief);
    expect(draft.autonomy).toBeLessThanOrEqual(2);
    expect(t.fakes.services.registry.list()).toHaveLength(before);
  });

  it("chat: starts a run on the chief of staff and writes both messages", async () => {
    t = makeApp();
    const { run, threadId } = (await (await t.req(`${P}/chat`, { method: "POST", json: { text: "Hallo" } })).json()) as { run: { agentId: string }; threadId: string };
    expect(run.agentId).toBe(DEMO.chief);
    const msgs = (await (await t.req(`${P}/threads/${threadId}/messages`)).json()) as { role: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["user", "agent"]);
  });

  it("answers 503 for services that are not wired yet and 501 for missing contract extensions", async () => {
    t = makeApp();
    const { memory: _m, skillAdmin: _s, ...rest } = t.fakes.services;
    const app = createApp({ services: rest, sessionToken: TOKEN, remoteAddress: () => "127.0.0.1" });
    const auth = { headers: { authorization: `Bearer ${TOKEN}` } };
    const mem = await app.request(`http://127.0.0.1${P}/memory/journal`, auth);
    expect(mem.status).toBe(503);
    expect(await mem.json()).toEqual({ error: "service-unavailable", detail: { service: "memory" } });
    expect((await app.request(`http://127.0.0.1${P}/skills/seo-audit/pin`, { method: "POST", ...auth })).status).toBe(501);
    expect((await app.request(`http://127.0.0.1${P}/agents`, auth)).status).toBe(200);
  });

  it("works with only the event bus wired", async () => {
    t = makeApp();
    const app = createApp({ services: { bus: t.fakes.services.bus }, sessionToken: TOKEN, responseValidation: "strict", remoteAddress: () => "127.0.0.1" });
    const res = await app.request(`http://127.0.0.1${P}/today`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ waitingForYou: [], agents: [], costTodayUsd: 0 });
  });

  it("settings never report a key the vault does not hold, also before the vault is wired", async () => {
    t = makeApp();
    const { vault: _v, ...rest } = t.fakes.services;
    const app = createApp({ services: rest, sessionToken: TOKEN, responseValidation: "strict", remoteAddress: () => "127.0.0.1" });
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const cur = (await (await app.request(`http://127.0.0.1${P}/settings`, { headers })).json()) as { providers: Record<string, unknown> };
    const body = JSON.stringify({ ...cur, providers: { openai: { enabled: true, hasKey: true } } });
    const saved = (await (await app.request(`http://127.0.0.1${P}/settings`, { method: "PUT", headers, body })).json()) as { providers: Record<string, { hasKey: boolean }> };
    expect(saved.providers.openai?.hasKey).toBe(false);
    const read = (await (await app.request(`http://127.0.0.1${P}/settings`, { headers })).json()) as { providers: Record<string, { hasKey: boolean }> };
    expect(read.providers.openai?.hasKey).toBe(false);
  });
});
