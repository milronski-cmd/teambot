import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Api, type ApiRoutes } from "@teambot/contracts";
import { createApp } from "../src/app.ts";
import { DEMO, DEMO_HOOK_TOKEN } from "../src/demo-data.ts";
import { makeApp, pairPhone, TOKEN, type TestApp } from "./helpers.ts";

const P8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();

let t: TestApp;
const dirs: string[] = [];
afterEach(() => {
  t?.fakes.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempHome = () => {
  const d = mkdtempSync(join(tmpdir(), "tb5-server-"));
  dirs.push(d);
  return d;
};

const P = "/api/v1";
const mcpConfig = { id: "files", label: "Bestanden", transport: { kind: "stdio", command: "node", args: ["server.js"] }, enabled: true };

describe("contract coverage", () => {
  it("answers every route in contracts/src/api.ts with a response that matches its schema", async () => {
    const shutdown = vi.fn();
    t = makeApp({ onShutdownRequest: shutdown });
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
    const phone = await pairPhone(t);

    const calls: Record<keyof ApiRoutes, () => Promise<Response>> = {
      health: () => t.anon(`${P}/health`),
      session: () => t.anon(`${P}/session`),
      today: () => t.req(`${P}/today`),
      presence: () => t.req(`${P}/presence`, { method: "POST", json: { idleSeconds: 12, locked: false } }),
      network: () => t.req(`${P}/network`),
      hello: () => t.anon(`${P}/hello?device=dev_demo_iphone&nonce=0123456789abcdef`),
      dashboardSession: () => t.anon(`${P}/devices/dashboard-session`, { method: "POST", headers: { authorization: `Bearer ${phone.token}`, origin: "http://127.0.0.1:4848" } }),
      listAgents: () => t.req(`${P}/agents`),
      getAgent: () => t.req(`${P}/agents/${agent.slug}`),
      draftAgent: () => t.req(`${P}/agents/draft`, { method: "POST", json: { description: "Iemand die elke week mijn agenda opruimt" } }),
      saveAgent: () => t.req(`${P}/agents/${agent.id}`, { method: "PUT", json: { ...agent, name: "Sem 2" } }),
      deleteAgent: () => t.req(`${P}/agents/${DEMO.leads}`, { method: "DELETE" }),
      listTeams: () => t.req(`${P}/teams`),
      saveTeam: () => t.req(`${P}/teams/${team.id}`, { method: "PUT", json: team }),
      templates: () => t.req(`${P}/templates`),
      installTemplate: () => t.req(`${P}/templates/agenda-assistent/install`, { method: "POST", json: { overrides: { name: "Agenda" } } }),
      chat: () => t.req(`${P}/chat`, { method: "POST", json: { text: "Hoe staan de sites ervoor?" } }),
      threads: () => t.req(`${P}/threads?agentId=${DEMO.chief}`),
      messages: () => t.req(`${P}/threads/thr_demo_chief/messages`),
      listRuns: () => t.req(`${P}/runs?agentId=${DEMO.seo}&limit=10`),
      steer: () => t.req(`${P}/runs/${runningRun.id}/steer`, { method: "POST", json: { text: "Neem ook december mee" } }),
      stopRun: () => t.req(`${P}/runs/${runningRun.id}/stop`, { method: "POST" }),
      getRun: () => t.req(`${P}/runs/run_demo_seo_week`),
      submitTask: () => t.req(`${P}/tasks`, { method: "POST", json: { text: "Controleer de laadsnelheid van de homepage" } }),
      listTasks: () => t.req(`${P}/tasks?status=done,failed`),
      getTask: () => t.req(`${P}/tasks/tsk_demo_seo_week`),
      answerTask: () => t.req(`${P}/tasks/tsk_demo_lead_followup/answer`, { method: "POST", json: { text: "Gebruik de prijslijst van november." } }),
      taskAction: () => t.req(`${P}/tasks/tsk_demo_lead_followup/pause`, { method: "POST" }),
      listGoals: () => t.req(`${P}/goals`),
      saveGoal: () => t.req(`${P}/goals/${goal.id}`, { method: "PUT", json: goal }),
      goalReadings: () => t.req(`${P}/goals/${goal.id}/readings`),
      deleteGoal: () => t.req(`${P}/goals/${DEMO.goalSolar}`, { method: "DELETE" }),
      approvals: () => t.req(`${P}/approvals`),
      decide: () => t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true } }),
      decisions: () => t.req(`${P}/decisions?status=proposed`),
      changes: () => t.req(`${P}/changes`),
      changeStats: () => t.req(`${P}/changes/stats?agentId=${DEMO.seo}`),
      memorySearch: () => t.req(`${P}/memory/search`, { method: "POST", json: { query: "WordPress" } }),
      memoryItem: () => t.req(`${P}/memory/items/${memItem.id}`),
      memorySave: () => t.req(`${P}/memory/items/${memItem.id}`, { method: "PUT", json: { ...memItem, content: "Korte updates graag." } }),
      memoryHistory: () => t.req(`${P}/memory/items/${memItem.id}/history`),
      memoryForget: () => t.req(`${P}/memory/items/mem_demo_region`, { method: "DELETE" }),
      memoryJournal: () => t.req(`${P}/memory/journal`),
      memoryUndo: async () => {
        const journal = (await (await t.req(`${P}/memory/journal`)).json()) as { id: string; undone: boolean }[];
        return t.req(`${P}/memory/journal/${journal.find((j) => !j.undone)!.id}/undo`, { method: "POST" });
      },
      memoryUndoBatch: () => t.req(`${P}/memory/batches/dream_demo/undo`, { method: "POST" }),
      skills: () => t.req(`${P}/skills`),
      skill: () => t.req(`${P}/skills/seo-audit`),
      installSkill: () => t.req(`${P}/skills/install`, { method: "POST", json: { kind: "github", ref: "owner/repo/skill" } }),
      skillAction: () => t.req(`${P}/skills/content-rewrite/promote`, { method: "POST" }),
      knowledge: () => t.req(`${P}/knowledge?q=core`),
      watchers: () => t.req(`${P}/knowledge/watchers`),
      saveWatcher: () => t.req(`${P}/knowledge/watchers/${watcher.id}`, { method: "PUT", json: { ...watcher, enabled: false } }),
      deleteWatcher: () => t.req(`${P}/knowledge/watchers/${watcher.id}`, { method: "DELETE" }),
      forwardLink: () => t.req(`${P}/knowledge/forward`, { method: "POST", json: { url: "https://example.com/new-tool" } }),
      learning: () => t.req(`${P}/learning`),
      learningAction: () => t.req(`${P}/learning/lrn_demo_title_year/approve`, { method: "POST" }),
      routines: () => t.req(`${P}/routines`),
      saveRoutine: () => t.req(`${P}/routines/${routine.id}`, { method: "PUT", json: { ...routine, enabled: false } }),
      deleteRoutine: () => t.req(`${P}/routines/rtn_demo_goal_leads`, { method: "DELETE" }),
      calendar: () => t.req(`${P}/routines/calendar?from=2026-12-07T00:00:00Z&to=2026-12-14T00:00:00Z`),
      hook: () => t.anon(`${P}/hooks/forms/contact`, { method: "POST", json: { name: "Test" }, headers: { "x-teambot-hook-token": DEMO_HOOK_TOKEN } }),
      jobs: () => t.req(`${P}/jobs?status=queued&limit=5`),
      logins: () => t.req(`${P}/logins`),
      saveLogin: () => t.req(`${P}/logins/${login.id}`, { method: "PUT", json: login }),
      setLoginSecret: () => t.req(`${P}/logins/${login.id}/secret`, { method: "PUT", json: { secret: { password: "demo-secret" } } }),
      loginStation: () => t.req(`${P}/logins/${login.id}/station`, { method: "POST" }),
      finishLoginStation: () => t.req(`${P}/logins/${login.id}/station/finish`, { method: "POST" }),
      cancelLoginStation: () => t.req(`${P}/logins/${login.id}/station/cancel`, { method: "POST" }),
      computers: () => t.req(`${P}/computers`),
      host: () => t.req(`${P}/host`),
      hostAllow: () => t.req(`${P}/host/allow`, { method: "POST", json: { ms: 60_000 } }),
      hostStop: () => t.req(`${P}/host/stop`, { method: "POST" }),
      providers: () => t.req(`${P}/providers`),
      setProviderKey: () => t.req(`${P}/providers/openai/key`, { method: "PUT", json: { key: "sk-test-not-a-real-key" } }),
      settings: () => t.req(`${P}/settings`),
      saveSettings: () => t.req(`${P}/settings`, { method: "PUT", json: { ...settings, theme: "dark", embeddings: { allowModelDownload: true } } }),
      embeddingModel: () => t.req(`${P}/embeddings/model`),
      downloadEmbeddingModel: () => t.req(`${P}/embeddings/model/download`, { method: "POST" }),
      mcpServers: () => t.req(`${P}/mcp/servers`),
      saveMcpServer: () => t.req(`${P}/mcp/servers/files`, { method: "PUT", json: mcpConfig }),
      mcpSignIn: () => t.req(`${P}/mcp/servers/files/auth`, { method: "POST" }),
      deleteMcpServer: () => t.req(`${P}/mcp/servers/files`, { method: "DELETE" }),
      audit: () => t.req(`${P}/audit?from=0`),
      auditVerify: () => t.req(`${P}/audit/verify`),
      evalsLatest: () => t.req(`${P}/evals/latest`),
      licenses: () => t.req(`${P}/licenses`),
      pairingCode: () => t.req(`${P}/devices/pairing-code`, { method: "POST", json: { purpose: "device" } }),
      pair: async () => {
        const { code } = (await (await t.req(`${P}/devices/pairing-code`, { method: "POST" })).json()) as { code: string };
        return t.anon(`${P}/devices/pair`, { method: "POST", json: { code, name: "Test-iPhone", platform: "ios" } });
      },
      devices: () => t.req(`${P}/devices`),
      setPushToken: () => t.req(`${P}/devices/dev_demo_iphone/push-token`, { method: "PUT", json: { pushToken: "a".repeat(64) } }),
      setApnsKey: () => t.req(`${P}/push/apns-key`, { method: "PUT", json: { key: P8 } }),
      pushTest: async () => {
        const cur = (await (await t.req(`${P}/settings`)).json()) as object;
        await t.req(`${P}/settings`, { method: "PUT", json: { ...cur, push: { apns: { keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "app.teambot.companion" } } } });
        return t.req(`${P}/push/test`, { method: "POST" });
      },
      pushKey: () => t.req(`${P}/devices/push-key`),
      revokeDevice: () => t.req(`${P}/devices/dev_demo_iphone`, { method: "DELETE" }),
      channels: () => t.req(`${P}/channels`),
      channelSenders: () => t.req(`${P}/channels/senders`),
      revokeSender: () => t.req(`${P}/channels/senders/telegram/100200300`, { method: "DELETE" }),
      stopAll: () => t.req(`${P}/stop-all`, { method: "POST" }),
      resumeAll: () => t.req(`${P}/resume-all`, { method: "POST" }),
      shutdown: () => t.req(`${P}/system/shutdown`, { method: "POST" }),
    };

    expect(Object.keys(calls).sort()).toEqual(Object.keys(Api).sort());
    const notFound = new Set(["memoryUndoBatch"]);
    for (const [key, call] of Object.entries(calls)) {
      const res = await call();
      const body = await res.text();
      expect(res.status, `${key}: ${body}`).toBe(notFound.has(key) ? 404 : 200);
    }
    await vi.waitFor(() => expect(shutdown).toHaveBeenCalledOnce());
  });

  it("createApp checks that every contract route has a handler", () => {
    const fakes = makeApp().fakes;
    expect(() => createApp({ services: fakes.services, sessionToken: TOKEN })).not.toThrow();
    fakes.close();
  });
});

describe("auth from the contract", () => {
  it("local routes refuse a paired phone; shared routes accept it", async () => {
    t = makeApp();
    const { token } = await pairPhone(t);
    const phone = { authorization: `Bearer ${token}` };
    const agent = t.fakes.data.agents[1]!;
    // A phone must not raise an agent's autonomy or change settings, keys, logins, MCP servers or pairing.
    const local: [string, RequestInit & { json?: unknown }][] = [
      [`${P}/agents/${agent.id}`, { method: "PUT", json: { ...agent, autonomy: 3 } }],
      [`${P}/agents/${agent.id}`, { method: "DELETE" }],
      [`${P}/settings`, { method: "PUT", json: {} }],
      [`${P}/providers/openai/key`, { method: "PUT", json: { key: "sk-test-1234567890" } }],
      [`${P}/embeddings/model/download`, { method: "POST" }],
      [`${P}/logins/lgn_demo_wp/secret`, { method: "PUT", json: { secret: { a: "b" } } }],
      [`${P}/mcp/servers/files`, { method: "PUT", json: mcpConfig }],
      [`${P}/skills/install`, { method: "POST", json: { kind: "github", ref: "a/b" } }],
      [`${P}/devices/pairing-code`, { method: "POST" }],
      [`${P}/presence`, { method: "POST", json: { idleSeconds: 1, locked: false } }],
      [`${P}/system/shutdown`, { method: "POST" }],
      [`${P}/channels/senders/telegram/100200300`, { method: "DELETE" }],
    ];
    for (const [path, init] of local) {
      const res = await t.req(path, { ...init, headers: phone });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ error: "local-only" });
    }
    expect((await t.req(`${P}/today`, { headers: phone })).status).toBe(200);
    expect((await t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true }, headers: phone })).status).toBe(200);
    expect((await t.req(`${P}/stop-all`, { method: "POST", headers: phone })).status).toBe(200);
  });

  it("decide from a phone records via=phone and the device as actor", async () => {
    t = makeApp();
    const { token, deviceId } = await pairPhone(t);
    const a = (await (await t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true }, headers: { authorization: `Bearer ${token}` } })).json()) as { decidedVia: string };
    expect(a.decidedVia).toBe("phone");
    expect(t.fakes.services.audit.list().at(-1)).toMatchObject({ actor: `user:${deviceId}`, action: "api.decide" });
  });

  it("a phone only manages its own device", async () => {
    t = makeApp();
    const { token, deviceId } = await pairPhone(t);
    const phone = { authorization: `Bearer ${token}` };
    expect((await t.req(`${P}/devices/dev_demo_iphone/push-token`, { method: "PUT", json: { pushToken: "x".repeat(64) }, headers: phone })).status).toBe(403);
    expect((await t.req(`${P}/devices/dev_demo_iphone`, { method: "DELETE", headers: phone })).status).toBe(403);
    const own = await t.req(`${P}/devices/${deviceId}/push-token`, { method: "PUT", json: { pushToken: "y".repeat(64) }, headers: phone });
    expect(await own.json()).toMatchObject({ id: deviceId, hasPush: true });
    expect(JSON.stringify(await (await t.req(`${P}/devices`)).json())).not.toContain("y".repeat(64));
  });

  it("errors are { error, message } with the service's status", async () => {
    t = makeApp();
    const res = await t.req(`${P}/agents/agt_missing`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not-found", message: "agent not found", detail: { what: "agent" } });
    const unauth = await t.anon(`${P}/today`);
    expect(unauth.status).toBe(401);
    expect(await unauth.json()).toMatchObject({ error: "unauthenticated", message: expect.any(String) });
    const conflict = await t.req(`${P}/tasks/tsk_demo_seo_week/answer`, { method: "POST", json: { text: "ja" } });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "task-not-waiting" });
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
    expect(await res.json()).toMatchObject({ status: "denied", decidedVia: "dashboard" });
    const again = await t.req(`${P}/approvals/apr_demo_meta_title`, { method: "POST", json: { approve: true } });
    expect(again.status).toBe(409);
    expect((await t.req(`${P}/approvals/apr_missing`, { method: "POST", json: { approve: true } })).status).toBe(404);
    expect(t.fakes.services.audit.list().at(-1)).toMatchObject({ actor: "user", action: "api.decide", subject: "apr_demo_meta_title" });
    expect(t.fakes.services.audit.verify()).toEqual({ ok: true });
  });

  it("decisions come from council.records, filtered by status", async () => {
    t = makeApp();
    const all = (await (await t.req(`${P}/decisions`)).json()) as { decision: { contradictsUser: boolean; status: string }; proposal: { userIdea?: string }; critique: { strongestCounterArgument: string } }[];
    const c = all.find((x) => x.decision.contradictsUser)!;
    expect(c.proposal.userIdea).toBeTruthy();
    expect(c.critique.strongestCounterArgument.length).toBeGreaterThan(10);
    const records = vi.spyOn(t.fakes.services.council, "records");
    await t.req(`${P}/decisions?status=approved`);
    expect(records).toHaveBeenCalledWith({ status: ["approved"] });
    expect((await t.req(`${P}/decisions?status=bogus`)).status).toBe(400);
  });

  it("getRun: the run from the runtime with its trace from the bus", async () => {
    t = makeApp();
    const { run, events } = (await (await t.req(`${P}/runs/run_demo_seo_week`)).json()) as { run: { status: string; skillsLoaded: unknown[] }; events: { type: string }[] };
    expect(run.status).toBe("succeeded");
    expect(run.skillsLoaded).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["run.started", "run.skill.loaded", "run.skill.loaded", "run.tool.call", "run.tool.result", "run.usage", "run.finished", "approval.requested"]);
    expect((await t.req(`${P}/runs/run_does_not_exist`)).status).toBe(404);
  });

  it("listRuns filters by agent, task and status", async () => {
    t = makeApp();
    const runs = (await (await t.req(`${P}/runs?taskId=tsk_demo_seo_week&status=succeeded`)).json()) as { id: string }[];
    expect(runs.map((r) => r.id)).toEqual(["run_demo_seo_week"]);
    expect((await t.req(`${P}/runs?limit=0`)).status).toBe(400);
  });

  it("getTask: runs from the runtime, subtasks and the step records", async () => {
    t = makeApp();
    const r = (await (await t.req(`${P}/tasks/tsk_demo_seo_week`)).json()) as { runs: { id: string }[]; subtasks: { id: string }[]; steps: unknown[] };
    expect(r.runs.map((x) => x.id)).toEqual(["run_demo_seo_week"]);
    expect(r.subtasks.map((x) => x.id)).toEqual(["tsk_demo_meta_title"]);
    expect(r.steps).toEqual([]);
  });

  it("answerTask: the waiting task continues and the answer becomes a step", async () => {
    t = makeApp();
    const task = (await (await t.req(`${P}/tasks/tsk_demo_lead_followup/answer`, { method: "POST", json: { text: "Prijslijst november" } })).json()) as { status: string };
    expect(task.status).toBe("queued");
    const detail = (await (await t.req(`${P}/tasks/tsk_demo_lead_followup`)).json()) as { steps: { step: string }[] };
    expect(detail.steps.map((s) => s.step)).toEqual(["answer"]);
    expect((await t.req(`${P}/tasks/tsk_demo_lead_followup/answer`, { method: "POST", json: { text: "" } })).status).toBe(400);
  });

  it("validates bodies, params and actions", async () => {
    t = makeApp();
    expect((await t.req(`${P}/tasks`, { method: "POST", json: { text: "" } })).status).toBe(400);
    expect((await t.req(`${P}/tasks`, { method: "POST", body: "{not json", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await t.req(`${P}/tasks?status=bogus`)).status).toBe(400);
    expect((await t.req(`${P}/jobs?status=bogus`)).status).toBe(400);
    expect((await t.req(`${P}/tasks/tsk_demo_seo_week/explode`, { method: "POST" })).status).toBe(400);
    expect((await t.req(`${P}/skills/seo-audit/explode`, { method: "POST" })).status).toBe(400);
    expect((await t.req(`${P}/learning/lrn_demo_title_year/explode`, { method: "POST" })).status).toBe(400);
    const agent = t.fakes.data.agents[1]!;
    expect((await t.req(`${P}/agents/agt_other`, { method: "PUT", json: agent })).status).toBe(400);
    expect((await t.req(`${P}/routines/calendar?from=2026-12-01&to=2027-06-01`)).status).toBe(400);
    expect((await t.req(`${P}/agents/agt_missing`)).status).toBe(404);
    expect((await t.req(`${P}/nope`)).status).toBe(404);
    expect((await t.req(`${P}/knowledge/forward`, { method: "POST", json: { url: "javascript:alert(1)" } })).status).toBe(400);
    expect((await t.req(`${P}/knowledge/watchers/wat_missing`, { method: "DELETE" })).status).toBe(404);
  });

  it("refuses __proto__ keys in bodies", async () => {
    t = makeApp();
    const s = (await (await t.req(`${P}/settings`)).json()) as Record<string, unknown>;
    const body = JSON.stringify({ ...s, providers: {} }).replace('"providers":{}', '"providers":{"__proto__":{"enabled":true}}');
    const res = await t.req(`${P}/settings`, { method: "PUT", body, headers: { "content-type": "application/json" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid-key" });
  });

  it("does not delete the chief of staff", async () => {
    t = makeApp();
    expect((await t.req(`${P}/agents/${DEMO.chief}`, { method: "DELETE" })).status).toBe(409);
  });

  it("setProviderKey: the key goes to vault login provider-<id> as { apiKey }, is never echoed, and settings derive hasKey", async () => {
    t = makeApp();
    const key = "sk-live-abcdefghijklmnop";
    const res = await t.req(`${P}/providers/anthropic/key`, { method: "PUT", json: { key } });
    expect(await res.text()).not.toContain(key);
    expect(await t.fakes.services.vault.getSecret("provider-anthropic")).toEqual({ apiKey: key });
    expect(t.fakes.services.vault.logins().find((l) => l.id === "provider-anthropic")).toMatchObject({ kind: "api-key", service: "provider:anthropic" });
    const settings = (await (await t.req(`${P}/settings`)).json()) as { providers: Record<string, { hasKey: boolean; enabled: boolean }> };
    expect(settings.providers.anthropic).toMatchObject({ hasKey: true, enabled: true });
    expect(JSON.stringify(t.fakes.services.audit.list())).not.toContain(key);
    expect(await (await t.req(`${P}/logins`)).text()).not.toContain(key);
    expect((await t.req(`${P}/providers/Bad%20Id/key`, { method: "PUT", json: { key } })).status).toBe(400);
  });

  it("setLoginSecret writes the secret for an existing login only and never returns it", async () => {
    t = makeApp();
    const res = await t.req(`${P}/logins/lgn_demo_wp/secret`, { method: "PUT", json: { secret: { password: "hunter2-demo" } } });
    expect(await res.json()).toEqual({ ok: true });
    expect(await t.fakes.services.vault.getSecret("lgn_demo_wp")).toEqual({ password: "hunter2-demo" });
    expect((await t.req(`${P}/logins/lgn_missing/secret`, { method: "PUT", json: { secret: { a: "b" } } })).status).toBe(404);
    expect((await t.req(`${P}/logins/lgn_demo_wp/secret`, { method: "PUT", json: { secret: {} } })).status).toBe(400);
  });

  it("saveSettings ignores a client-sent hasKey and applies the channel settings", async () => {
    t = makeApp();
    const configure = vi.spyOn(t.fakes.services.gateway, "configure");
    const s = (await (await t.req(`${P}/settings`)).json()) as Record<string, unknown>;
    const channels = { telegram: { enabled: true, loginId: "lgn_demo_tg", takesNotifications: true } };
    const saved = (await (await t.req(`${P}/settings`, { method: "PUT", json: { ...s, channels, providers: { openai: { enabled: true, hasKey: true } } } })).json()) as {
      providers: Record<string, { hasKey: boolean }>;
    };
    expect(saved.providers.openai?.hasKey).toBe(false);
    expect(configure).toHaveBeenCalledWith(channels);
    const status = (await (await t.req(`${P}/channels`)).json()) as { kind: string }[];
    expect(status.map((c) => c.kind)).toContain("telegram");
  });

  it("setApnsKey keeps the .p8 key in the vault only; the settings show hasKey, never the key", async () => {
    t = makeApp();
    const bad = [
      "not a key",
      generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
      "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
    ];
    for (const key of bad) {
      const res = await t.req(`${P}/push/apns-key`, { method: "PUT", json: { key } });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("invalid-apns-key");
      expect(text).not.toContain(key.replace(/-----[A-Z ]+-----/g, "").trim().slice(0, 12));
    }
    const before = (await (await t.req(`${P}/settings`)).json()) as { push: { apns: { hasKey: boolean } } };
    expect(before.push.apns.hasKey).toBe(false);
    expect((await t.req(`${P}/push/apns-key`, { method: "PUT", json: { key: `  ${P8.replace(/\n/g, "\r\n")}  ` } })).status).toBe(200);
    expect(await t.fakes.services.vault.getSecret("push-apns")).toEqual({ key: P8 });
    expect(t.fakes.services.vault.logins().find((l) => l.id === "push-apns")).toMatchObject({ kind: "api-key", allowedAgentIds: [] });
    const after = await (await t.req(`${P}/settings`)).text();
    expect(JSON.parse(after)).toMatchObject({ push: { apns: { hasKey: true } } });
    expect(after).not.toContain("PRIVATE KEY");
    const saved = (await (await t.req(`${P}/settings`, { method: "PUT", json: { ...JSON.parse(after), push: { apns: { keyId: "ABC123DEFG", hasKey: false } } } })).json()) as { push: { apns: object } };
    expect(saved.push.apns).toEqual({ keyId: "ABC123DEFG", hasKey: true });
    const wrongId = await t.req(`${P}/settings`, { method: "PUT", json: { ...JSON.parse(after), push: { apns: { keyId: "abc", hasKey: false } } } });
    expect(wrongId.status).toBe(400);
  });

  it("pushTest says what is missing, then sends through the notifier; a phone may not use either push route", async () => {
    t = makeApp();
    const missing = await t.req(`${P}/push/test`, { method: "POST" });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: "push-not-configured", detail: { missing: ["keyId", "teamId", "bundleId", "key"] } });
    const cur = (await (await t.req(`${P}/settings`)).json()) as object;
    await t.req(`${P}/settings`, { method: "PUT", json: { ...cur, push: { apns: { keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "app.teambot.companion" } } } });
    expect(await (await t.req(`${P}/push/test`, { method: "POST" })).json()).toMatchObject({ detail: { missing: ["key"] } });
    await t.req(`${P}/push/apns-key`, { method: "PUT", json: { key: P8 } });
    const results = [{ deviceId: "dev_demo_iphone", name: "iPhone", ok: true }];
    const testPush = vi.fn(async () => results);
    t.fakes.services.notifier.testPush = testPush;
    const sent = await t.req(`${P}/push/test`, { method: "POST" });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toEqual({ results });
    expect(testPush).toHaveBeenCalledOnce();

    const { token } = await pairPhone(t);
    const phone = { authorization: `Bearer ${token}` };
    expect((await t.anon(`${P}/push/test`, { method: "POST", headers: phone })).status).toBe(403);
    expect((await t.anon(`${P}/push/apns-key`, { method: "PUT", headers: phone, json: { key: P8 } })).status).toBe(403);
    expect(testPush).toHaveBeenCalledOnce();
  });

  it("saveSettings applies a changed embedding download setting at once, and only when it changed", async () => {
    t = makeApp();
    const apply = vi.spyOn(t.fakes.services.embeddings!, "apply");
    const s = (await (await t.req(`${P}/settings`)).json()) as { embeddings: { allowModelDownload: boolean } };
    expect(s.embeddings).toEqual({ allowModelDownload: false });
    expect(await (await t.req(`${P}/embeddings/model`)).json()).toMatchObject({ allowDownload: false, state: "missing" });
    expect((await t.req(`${P}/embeddings/model/download`, { method: "POST" })).status).toBe(409);
    await t.req(`${P}/settings`, { method: "PUT", json: { ...s, theme: "dark" } });
    expect(apply).not.toHaveBeenCalled();
    await t.req(`${P}/settings`, { method: "PUT", json: { ...s, embeddings: { allowModelDownload: true } } });
    expect(apply).toHaveBeenCalledOnce();
    expect(await (await t.req(`${P}/embeddings/model`)).json()).toMatchObject({ allowDownload: true });
    expect(await (await t.req(`${P}/embeddings/model/download`, { method: "POST" })).json()).toMatchObject({ state: "present" });
  });

  it("presence goes to the notifier and the computer and answers where the person is", async () => {
    t = makeApp();
    const computer = vi.spyOn(t.fakes.services.computer, "reportPresence");
    const away = await t.req(`${P}/presence`, { method: "POST", json: { idleSeconds: 900, locked: true } });
    expect(await away.json()).toEqual({ where: "away" });
    expect(computer).toHaveBeenCalledWith({ idleSeconds: 900, locked: true, shell: "desktop" });
  });

  it("draftAgent: an unsaved draft from the registry", async () => {
    t = makeApp();
    const before = t.fakes.services.registry.list().length;
    const draft = (await (await t.req(`${P}/agents/draft`, { method: "POST", json: { description: "Agenda-assistent die afspraken plant" } })).json()) as { reportsTo: string; autonomy: number };
    expect(draft.reportsTo).toBe(DEMO.chief);
    expect(draft.autonomy).toBeLessThanOrEqual(2);
    expect(t.fakes.services.registry.list()).toHaveLength(before);
    expect((await t.req(`${P}/agents/draft`, { method: "POST", json: { description: "  " } })).status).toBe(400);
  });

  it("installTemplate saves a new agent from a template; unknown slugs are 404", async () => {
    t = makeApp();
    const agent = (await (await t.req(`${P}/templates/agenda-assistent/install`, { method: "POST", json: {} })).json()) as { id: string; slug: string };
    expect(agent.slug).toBe("agenda-assistent");
    expect(t.fakes.services.registry.get(agent.id)).toBeDefined();
    expect((await t.req(`${P}/templates/nope/install`, { method: "POST", json: {} })).status).toBe(404);
  });

  it("chat: starts a run on the chief of staff and writes both messages", async () => {
    t = makeApp();
    const { run, threadId } = (await (await t.req(`${P}/chat`, { method: "POST", json: { text: "Hallo" } })).json()) as { run: { agentId: string }; threadId: string };
    expect(run.agentId).toBe(DEMO.chief);
    const msgs = (await (await t.req(`${P}/threads/${threadId}/messages`)).json()) as { role: string }[];
    expect(msgs.map((m) => m.role)).toEqual(["user", "agent"]);
    expect((await t.req(`${P}/threads/thr_missing/messages`)).status).toBe(404);
  });

  it("hook: routine token from header, query or bearer; wrong or missing token is 401; a session counts as authenticated", async () => {
    t = makeApp();
    const ok = (await (await t.anon(`${P}/hooks/forms/contact`, { method: "POST", json: { a: 1 }, headers: { "x-teambot-hook-token": DEMO_HOOK_TOKEN } })).json()) as { matched: number; jobIds: string[] };
    expect(ok.matched).toBe(1);
    expect(t.fakes.services.scheduler.getJob(ok.jobIds[0]!)).toMatchObject({ routineId: "rtn_demo_contact_form" });
    expect((await t.anon(`${P}/hooks/forms/contact?token=${DEMO_HOOK_TOKEN}`, { method: "POST", json: {} })).status).toBe(200);
    expect((await t.anon(`${P}/hooks/forms/contact`, { method: "POST", json: {}, headers: { authorization: `Bearer ${DEMO_HOOK_TOKEN}` } })).status).toBe(200);
    expect((await t.anon(`${P}/hooks/forms/contact`, { method: "POST", json: {}, headers: { "x-teambot-hook-token": "wrong-token-000000000" } })).status).toBe(401);
    expect((await t.anon(`${P}/hooks/unknown/path`, { method: "POST", json: {} })).status).toBe(401);
    const asUser = (await (await t.req(`${P}/hooks/unknown/path`, { method: "POST", json: {} })).json()) as { matched: number };
    expect(asUser.matched).toBe(0);
  });

  it("evalsLatest: the newest report in TEAMBOT_HOME/evals/reports as EvalSummary, baselines skipped", async () => {
    const home = tempHome();
    t = makeApp({ home });
    expect(await (await t.req(`${P}/evals/latest`)).json()).toBeNull();
    const dir = join(home, "evals", "reports");
    mkdirSync(dir, { recursive: true });
    const report = (runId: string, pass: boolean) => ({
      version: 1, runId, mode: "offline", startedAt: "2026-12-08T10:00:00Z", finishedAt: "2026-12-08T10:05:00Z", durationMs: 300000, pass,
      summary: { total: 3, passed: pass ? 3 : 2, failed: pass ? 0 : 1, errors: 0, skipped: 0 },
      metrics: [{ name: "busy-rate", description: "share of needless changes", direction: "down", value: 0.1, samples: 3, pass: true }],
      regressions: [], scenarios: [{ id: "x" }],
    });
    writeFileSync(join(dir, "run-old.json"), JSON.stringify(report("run-old", false)));
    utimesSync(join(dir, "run-old.json"), new Date("2026-12-01"), new Date("2026-12-01"));
    writeFileSync(join(dir, "run-new.json"), JSON.stringify(report("run-new", true)));
    writeFileSync(join(dir, "latest-offline.json"), JSON.stringify(report("baseline", false)));
    utimesSync(join(dir, "latest-offline.json"), new Date("2027-01-01"), new Date("2027-01-01"));
    writeFileSync(join(dir, "broken.json"), "{");
    utimesSync(join(dir, "broken.json"), new Date("2027-01-02"), new Date("2027-01-02"));
    const latest = (await (await t.req(`${P}/evals/latest`)).json()) as Record<string, unknown>;
    expect(latest).toMatchObject({ runId: "run-new", pass: true, mode: "offline" });
    expect(latest).not.toHaveProperty("scenarios");
  });

  it("licenses: the installed app's licence files, the repo's LICENSE and NOTICE in a dev run", async () => {
    const repo = tempHome();
    writeFileSync(join(repo, "LICENSE"), "Apache License\r\nVersion 2.0\r\n");
    writeFileSync(join(repo, "NOTICE"), "TeamBot\nCopyright 2026 TeamBot contributors\n");
    t = makeApp({ resourcesDir: repo });
    expect(await (await t.req(`${P}/licenses`)).json()).toEqual({ teambot: "Apache License\nVersion 2.0\n\nTeamBot\nCopyright 2026 TeamBot contributors", thirdParty: null });

    const installed = tempHome();
    mkdirSync(join(installed, "licenses"));
    writeFileSync(join(installed, "licenses", "TeamBot-LICENSE.txt"), "Apache License");
    writeFileSync(join(installed, "licenses", "TeamBot-NOTICE.txt"), "TeamBot notice");
    writeFileSync(join(installed, "licenses", "THIRD_PARTY_LICENSES.txt"), "TeamBot 5.0.0 - third-party licences\n\nzod@4.6.7  MIT  [app]\n");
    t = makeApp({ resourcesDir: installed });
    expect(await (await t.req(`${P}/licenses`)).json()).toEqual({ teambot: "Apache License\n\nTeamBot notice", thirdParty: "TeamBot 5.0.0 - third-party licences\n\nzod@4.6.7  MIT  [app]" });
    expect((await t.anon(`${P}/licenses`)).status).toBe(401);
  });

  it("mcp: servers with their status, save, sign-in and delete", async () => {
    t = makeApp();
    expect(await (await t.req(`${P}/mcp/servers/files`, { method: "PUT", json: mcpConfig })).json()).toMatchObject({ id: "files", state: "idle" });
    const list = (await (await t.req(`${P}/mcp/servers`)).json()) as { config: { id: string }; status: { state: string } }[];
    expect(list).toEqual([{ config: expect.objectContaining({ id: "files" }), status: expect.objectContaining({ state: "idle" }) }]);
    expect((await t.req(`${P}/mcp/servers/other/auth`, { method: "POST" })).status).toBe(404);
    expect((await t.req(`${P}/mcp/servers/files`, { method: "DELETE" })).status).toBe(200);
    expect((await t.req(`${P}/mcp/servers/files`, { method: "DELETE" })).status).toBe(404);
  });

  it("pair passes the caller as clientKey and answers 400 for a wrong code", async () => {
    t = makeApp({ remote: "192.168.1.20", networkAccess: () => true });
    const redeem = vi.spyOn(t.fakes.services.gateway, "redeemPairingCode");
    const res = await t.anon(`${P}/devices/pair`, { method: "POST", json: { code: "abcd2345", name: "Telefoon", platform: "ios" } });
    expect(res.status).toBe(400);
    expect(redeem).toHaveBeenCalledWith("ABCD2345", { name: "Telefoon", platform: "ios" }, { clientKey: "192.168.1.20" });
  });

  it("answers 503 for services that are not wired", async () => {
    t = makeApp();
    const { memory: _m, ...rest } = t.fakes.services;
    const app = createApp({ services: rest, sessionToken: TOKEN, remoteAddress: () => "127.0.0.1" });
    const auth = { headers: { authorization: `Bearer ${TOKEN}` } };
    const mem = await app.request(`http://127.0.0.1${P}/memory/journal`, auth);
    expect(mem.status).toBe(503);
    expect(await mem.json()).toEqual({ error: "service-unavailable", message: "memory is not available", detail: { service: "memory" } });
    expect((await app.request(`http://127.0.0.1${P}/agents`, auth)).status).toBe(200);
  });

  it("works with only the event bus wired", async () => {
    t = makeApp();
    const app = createApp({ services: { bus: t.fakes.services.bus }, sessionToken: TOKEN, responseValidation: "strict", remoteAddress: () => "127.0.0.1" });
    const headers = { authorization: `Bearer ${TOKEN}` };
    const res = await app.request(`http://127.0.0.1${P}/today`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ waitingForYou: [], agents: [], costTodayUsd: 0 });
    expect(await (await app.request(`http://127.0.0.1${P}/presence`, { method: "POST", headers, body: JSON.stringify({ idleSeconds: 0, locked: false }) })).json()).toEqual({ where: "unknown" });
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
  });
});
