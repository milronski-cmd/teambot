import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, API_PREFIX, type AgentDefinition, type ApiRoutes, type Approval, type Login, type MemoryJournalEntry, type Message, type Run, type Task } from "@teambot/contracts";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { defaultDirs } from "../../src/paths.ts";
import { schemaKeys, type Brain } from "./fake-model.ts";
import { bootEngine, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine } from "./harness.ts";

let release: () => void = () => {};
const held = new Promise<void>((r) => (release = r));

const brain: Brain = (req) => {
  if (req.schema) {
    const keys = schemaKeys(req);
    if (keys.includes("workAlone")) return { json: { title: req.userText.slice(0, 60), type: "general", doneWhen: [], requiredEvidence: [], workAlone: true, resources: [] } };
    if (keys.includes("verdict")) return { json: { verdict: "pass", missing: [], reason: "ok" } };
    if (keys.includes("instructions") && keys.includes("slug")) {
      return { json: { slug: "agenda-hulp", name: "Agenda-hulp", role: "Ruimt elke week de agenda op", description: "", instructions: "Ruim de agenda op en meld conflicten.", skills: [], autonomy: 1, access: {}, language: "nl" } };
    }
    return undefined;
  }
  if (req.userText === "Blijf even nadenken.") return { text: "Klaar met nadenken.", hold: held };
  if (req.agent === "SEO-specialist" && req.userText.startsWith("Vraag")) {
    if (!req.lastUserText.includes("Gebruik de prijslijst")) return { toolCalls: [{ name: "ask_user", args: { question: "Welke prijslijst moet ik gebruiken?", options: ["november", "december"] } }] };
    return { toolCalls: [{ name: "task_report", args: { outcome: "succeeded", summary: "Klaar met de prijslijst van november.", evidence: [{ claim: "Antwoord", source: "de gebruiker", sourceKind: "user" }] } }] };
  }
  if (req.agent === "SEO-specialist" && req.userText.startsWith("Publiceer")) {
    if (!req.results.some((r) => r.name === "site_publish")) return { toolCalls: [{ name: "site_publish", args: { page: "/", title: "x" } }] };
    return { toolCalls: [{ name: "task_report", args: { outcome: "failed", summary: "Niet gepubliceerd: geweigerd." } }] };
  }
  if (req.taskTitle) return { toolCalls: [{ name: "task_report", args: { outcome: "nothing-needed", summary: "Niets te doen.", evidence: [{ claim: "Gecontroleerd", source: "https://example.nl/" }] } }] };
  return { text: "Hallo." };
};

let ctx: E2eContext;
let engine: Engine;

beforeAll(async () => {
  ctx = await setupE2e(brain);
  engine = await bootEngine(ctx.model, {
    webDistDir: defaultDirs.webDist,
    fixtures: [
      {
        descriptor: {
          id: "site_publish",
          name: "site_publish",
          description: "Publish a change to a page of the website.",
          inputSchema: { type: "object", properties: { page: { type: "string" }, title: { type: "string" } }, required: ["page", "title"] },
          action: "publish",
        },
        handler: async () => ({ published: true }),
      },
    ],
  });
  ctx.homes.push(engine.home);
}, 60_000);

afterAll(async () => {
  release();
  await engine?.stop();
  await teardownE2e(ctx);
});

const P = API_PREFIX;
const iso = () => new Date().toISOString();

describe("every route of contracts/src/api.ts against the real engine", () => {
  test("answers each route without a 5xx, with bodies that match the contract", async () => {
    const req = (path: string, init: { method?: string; json?: unknown; anon?: boolean; headers?: Record<string, string> } = {}) =>
      fetch(`${engine.url}${P}${path}`, {
        method: init.method ?? (init.json !== undefined ? "POST" : "GET"),
        headers: { ...(init.anon ? {} : { authorization: `Bearer ${engine.token}` }), ...(init.json !== undefined ? { "content-type": "application/json" } : {}), ...init.headers },
        ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
      });
    const json = async <T>(path: string, init?: Parameters<typeof req>[1]) => (await (await req(path, init)).json()) as T;

    const chief = (await json<{ agent: AgentDefinition }[]>("/agents"))[0]!.agent;
    const seo = await json<AgentDefinition>("/templates/seo/install", { json: {} });
    const skillDir = mkdtempSync(join(tmpdir(), "tb5-e2e-skill-"));
    ctx.homes.push(skillDir);
    mkdirSync(join(skillDir, "meeting-notes"));
    writeFileSync(join(skillDir, "meeting-notes", "SKILL.md"), "---\nname: meeting-notes\ndescription: Write short meeting notes with decisions and owners. Use after a meeting.\n---\n\n# Meeting notes\n\n1. Decisions first.\n2. One owner per action.\n");

    // Work that the later routes need: a finished chat, a task waiting for an answer, a pending approval.
    const chat = await json<{ run: Run; threadId: string }>("/chat", { json: { text: "Hoe gaat het?" } });
    await waitFor("chat reply", async () => (await json<Message[]>(`/threads/${chat.threadId}/messages`)).some((m) => m.role === "agent"));
    const thinking = await json<{ run: Run }>("/chat", { json: { text: "Blijf even nadenken." } });
    const question = await json<Task>("/tasks", { json: { text: "Vraag de gebruiker welke prijslijst geldt.", toAgentId: seo.id } });
    await waitFor("waiting-user", async () => (await json<{ task: Task }>(`/tasks/${question.id}`)).task.status === "waiting-user");
    await json<Task>("/tasks", { json: { text: "Publiceer de homepage.", toAgentId: seo.id } });
    const approval = await waitFor("approval", async () => (await json<Approval[]>("/approvals")).find((a) => a.status === "pending"));
    const goal = { id: "gol_e2e_traffic", title: "Meer verkeer", kpis: [{ id: "kpi_e2e_clicks", name: "Klikken", target: 2000, measure: "gsc:clicks site=example.nl 28d" }], createdAt: iso(), updatedAt: iso() };
    const login: Login = { id: "lgn_e2e_api", label: "Voorbeeld-API", service: "example-api", kind: "api-key", sites: [], allowedAgentIds: [seo.id], concurrency: "parallel", status: "ok", createdAt: iso() };
    const routine = {
      id: "rtn_e2e_hook",
      name: "Formulier binnen",
      agentId: seo.id,
      trigger: { kind: "webhook", path: "forms/contact", token: "e2e-hook-token-0123456789" },
      instruction: "Verwerk het formulier.",
      createdAt: iso(),
    };
    const memoryItem = { id: "mem_e2e_tone", kind: "fact", scope: { level: "global" }, content: "Schrijf kort en zonder jargon.", source: { kind: "user", at: iso() }, createdAt: iso(), updatedAt: iso() };
    const team = { id: "team_e2e_marketing", name: "Marketing", createdAt: iso() };
    const watcher = { id: "wat_e2e_blog", kind: "rss", target: "https://example.com/feed.xml", agentIds: [seo.id] };
    const mcpConfig = { id: "files", label: "Bestanden", transport: { kind: "stdio", command: "node", args: ["--version"] }, enabled: false };
    const settings = await json<object>("/settings");

    // Routes whose precondition this engine cannot meet without side effects on the PC answer a documented 4xx.
    const expected4xx: Partial<Record<keyof ApiRoutes, { status: number; why: string }>> = {
      loginStation: { status: 400, why: "an api-key login has no browser to sign in with (opening a visible browser is not done in tests)" },
      mcpSignIn: { status: 400, why: "a stdio server has no OAuth sign-in" },
      learningAction: { status: 404, why: "there is no learning proposal yet" },
      memoryUndoBatch: { status: 404, why: "no maintenance batch has this id" },
      revokeSender: { status: 404, why: "no channel sender is paired" },
      dashboardSession: { status: 403, why: "only a paired device's own page gets the dashboard cookie, not the local session" },
      pushTest: { status: 409, why: "APNs ids are not set: a configured test would call Apple" },
      downloadEmbeddingModel: { status: 409, why: "downloading the local embedding model is off by default" },
    };

    let deviceId = "";
    const calls: Record<keyof ApiRoutes, () => Promise<Response>> = {
      health: () => req("/health", { anon: true }),
      session: () => req("/session", { anon: true }),
      today: () => req("/today"),
      presence: () => req("/presence", { json: { idleSeconds: 3, locked: false } }),
      network: () => req("/network"),
      hello: () => req("/hello", { anon: true }),
      dashboardSession: () => req("/devices/dashboard-session", { method: "POST" }),
      listAgents: () => req("/agents"),
      getAgent: () => req(`/agents/${seo.id}`),
      draftAgent: () => req("/agents/draft", { json: { description: "Iemand die elke week mijn agenda opruimt" } }),
      installTemplate: () => req("/templates/agenda/install", { json: { overrides: { name: "Agenda" } } }),
      saveAgent: () => req(`/agents/${seo.id}`, { method: "PUT", json: { ...seo, description: "Zoekmachines" } }),
      deleteAgent: async () => req(`/agents/${(await json<AgentDefinition>("/agents/agenda")).id}`, { method: "DELETE" }),
      listTeams: () => req("/teams"),
      saveTeam: () => req(`/teams/${team.id}`, { method: "PUT", json: team }),
      templates: () => req("/templates"),
      chat: () => req("/chat", { json: { text: "Nog een vraag", threadId: chat.threadId } }),
      threads: () => req(`/threads?agentId=${chief.id}`),
      messages: () => req(`/threads/${chat.threadId}/messages`),
      listRuns: () => req(`/runs?agentId=${chief.id}&limit=10`),
      steer: () => req(`/runs/${thinking.run.id}/steer`, { json: { text: "Kort graag." } }),
      stopRun: () => req(`/runs/${thinking.run.id}/stop`, { method: "POST" }),
      getRun: () => req(`/runs/${chat.run.id}`),
      submitTask: () => req("/tasks", { json: { text: "Controleer de laadsnelheid van de homepage", toAgentId: seo.id } }),
      listTasks: () => req("/tasks?status=queued,running,waiting-user,done"),
      getTask: () => req(`/tasks/${question.id}`),
      answerTask: () => req(`/tasks/${question.id}/answer`, { json: { text: "Gebruik de prijslijst van november." } }),
      taskAction: async () => {
        const t = await json<Task>("/tasks", { json: { text: "Iets voor later", toAgentId: seo.id } });
        return req(`/tasks/${t.id}/pause`, { method: "POST" });
      },
      listGoals: () => req("/goals"),
      saveGoal: () => req(`/goals/${goal.id}`, { method: "PUT", json: goal }),
      goalReadings: () => req(`/goals/${goal.id}/readings`),
      deleteGoal: () => req(`/goals/${goal.id}`, { method: "DELETE" }),
      approvals: () => req("/approvals"),
      decide: () => req(`/approvals/${approval.id}`, { json: { approve: false, scope: "once" } }),
      decisions: () => req("/decisions"),
      changes: () => req("/changes"),
      changeStats: () => req(`/changes/stats?agentId=${seo.id}`),
      memorySave: () => req(`/memory/items/${memoryItem.id}`, { method: "PUT", json: memoryItem }),
      memorySearch: () => req("/memory/search", { json: { query: "jargon" } }),
      memoryItem: () => req(`/memory/items/${memoryItem.id}`),
      memoryHistory: () => req(`/memory/items/${memoryItem.id}/history`),
      memoryJournal: () => req("/memory/journal"),
      memoryUndo: async () => {
        const journal = await json<MemoryJournalEntry[]>("/memory/journal");
        return req(`/memory/journal/${journal[0]!.id}/undo`, { method: "POST" });
      },
      memoryForget: async () => {
        await req(`/memory/items/mem_e2e_forget`, { method: "PUT", json: { ...memoryItem, id: "mem_e2e_forget", content: "Tijdelijk feit om te vergeten." } });
        return req("/memory/items/mem_e2e_forget", { method: "DELETE" });
      },
      memoryUndoBatch: () => req("/memory/batches/batch_none/undo", { method: "POST" }),
      skills: () => req("/skills"),
      skill: () => req("/skills/seo-audit"),
      installSkill: () => req("/skills/install", { json: { kind: "file", ref: join(skillDir, "meeting-notes") } }),
      skillAction: () => req("/skills/weekly-report/disable", { method: "POST" }),
      knowledge: () => req("/knowledge?q=seo"),
      saveWatcher: () => req(`/knowledge/watchers/${watcher.id}`, { method: "PUT", json: watcher }),
      watchers: () => req("/knowledge/watchers"),
      deleteWatcher: () => req(`/knowledge/watchers/${watcher.id}`, { method: "DELETE" }),
      // A loopback link: the knowledge service refuses to open it and says so (a public link would leave the machine).
      forwardLink: () => req("/knowledge/forward", { json: { url: "http://127.0.0.1:9/private" } }),
      learning: () => req("/learning"),
      learningAction: () => req("/learning/lrn_none/approve", { method: "POST" }),
      saveRoutine: () => req(`/routines/${routine.id}`, { method: "PUT", json: routine }),
      routines: () => req("/routines"),
      calendar: () => req(`/routines/calendar?from=${encodeURIComponent(iso())}&to=${encodeURIComponent(new Date(Date.now() + 7 * 86_400_000).toISOString())}`),
      hook: () => req("/hooks/forms/contact", { anon: true, json: { name: "Test" }, headers: { "x-teambot-hook-token": routine.trigger.token } }),
      jobs: () => req("/jobs?limit=5"),
      deleteRoutine: () => req(`/routines/${routine.id}`, { method: "DELETE" }),
      saveLogin: () => req(`/logins/${login.id}`, { method: "PUT", json: login }),
      logins: () => req("/logins"),
      setLoginSecret: () => req(`/logins/${login.id}/secret`, { method: "PUT", json: { secret: { apiKey: "e2e-secret-value" } } }),
      loginStation: () => req(`/logins/${login.id}/station`, { method: "POST" }),
      finishLoginStation: () => req(`/logins/${login.id}/station/finish`, { method: "POST" }),
      cancelLoginStation: () => req(`/logins/${login.id}/station/cancel`, { method: "POST" }),
      computers: () => req("/computers"),
      host: () => req("/host"),
      hostAllow: () => req("/host/allow", { json: { ms: 60_000 } }),
      hostStop: () => req("/host/stop", { method: "POST" }),
      providers: () => req("/providers"),
      setProviderKey: () => req("/providers/openai/key", { method: "PUT", json: { key: "sk-e2e-not-a-real-key" } }),
      settings: () => req("/settings"),
      saveSettings: () => req("/settings", { method: "PUT", json: { ...settings, theme: "dark" } }),
      embeddingModel: () => req("/embeddings/model"),
      downloadEmbeddingModel: () => req("/embeddings/model/download", { method: "POST" }),
      saveMcpServer: () => req(`/mcp/servers/${mcpConfig.id}`, { method: "PUT", json: mcpConfig }),
      mcpServers: () => req("/mcp/servers"),
      mcpSignIn: () => req(`/mcp/servers/${mcpConfig.id}/auth`, { method: "POST" }),
      deleteMcpServer: () => req(`/mcp/servers/${mcpConfig.id}`, { method: "DELETE" }),
      audit: () => req("/audit?from=0"),
      auditVerify: () => req("/audit/verify"),
      evalsLatest: () => req("/evals/latest"),
      licenses: () => req("/licenses"),
      pairingCode: () => req("/devices/pairing-code", { json: { purpose: "device" } }),
      pair: async () => {
        // A new pairing code replaces the previous one, so pair with a fresh code.
        const fresh = await json<{ code: string }>("/devices/pairing-code", { json: { purpose: "device" } });
        const res = await req("/devices/pair", { anon: true, json: { code: fresh.code, name: "Test-iPhone", platform: "ios" } });
        deviceId = ((await res.clone().json()) as { device?: { id: string } }).device?.id ?? "dev_unpaired";
        return res;
      },
      devices: () => req("/devices"),
      setPushToken: () => req(`/devices/${deviceId}/push-token`, { method: "PUT", json: { pushToken: "a".repeat(64) } }),
      setApnsKey: () => req("/push/apns-key", { method: "PUT", json: { key: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "pem", type: "pkcs8" }).toString() } }),
      pushTest: () => req("/push/test", { method: "POST" }),
      pushKey: () => req("/devices/push-key"),
      revokeDevice: () => req(`/devices/${deviceId}`, { method: "DELETE" }),
      channels: () => req("/channels"),
      channelSenders: () => req("/channels/senders"),
      revokeSender: () => req("/channels/senders/telegram/100200300", { method: "DELETE" }),
      stopAll: () => req("/stop-all", { method: "POST" }),
      resumeAll: () => req("/resume-all", { method: "POST" }),
      shutdown: () => req("/system/shutdown", { method: "POST" }),
    };
    expect(Object.keys(calls).sort()).toEqual(Object.keys(Api).sort());

    const failures: string[] = [];
    for (const [key, call] of Object.entries(calls) as [keyof ApiRoutes, () => Promise<Response>][]) {
      if (key === "shutdown") continue;
      if (key === "stopRun") release();
      const res = await call();
      const body = await res.text();
      const want = expected4xx[key]?.status ?? 200;
      if (res.status !== want) {
        failures.push(`${key}: ${res.status} (wanted ${want}) ${body.slice(0, 300)}`);
        continue;
      }
      if (want === 200) {
        const parsed = (Api[key].response as { safeParse(v: unknown): { success: boolean; error?: { message: string } } }).safeParse(body ? JSON.parse(body) : undefined);
        if (!parsed.success) failures.push(`${key}: response does not match the contract: ${parsed.error?.message.slice(0, 300)}`);
      }
    }
    expect(failures).toEqual([]);

    // The inbox's "recently decided" list; plain GET /approvals (the iPhone app) stays pending-only.
    const decided = await json<Approval[]>("/approvals?status=decided&limit=5");
    expect(decided.find((a) => a.id === approval.id)).toMatchObject({ status: "denied", decidedVia: "dashboard" });
    expect((await json<Approval[]>("/approvals")).some((a) => a.id === approval.id)).toBe(false);
    expect(await json<Approval[]>(`/approvals?status=decided&since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`)).toEqual([]);

    // The live streams.
    const ctl = new AbortController();
    const sse = await fetch(`${engine.url}${P}/events?types=task.`, { headers: { authorization: `Bearer ${engine.token}` }, signal: ctl.signal });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    ctl.abort();
    expect((await req(`/computers/agt_nobody/live?access_token=${engine.token}`, { anon: true })).status).toBe(404);
    expect((await req(`/logins/lgn_nobody/station/live`)).status).toBe(404);

    // The dashboard is served from the web build, with the SPA fallback; API paths never fall through to it.
    const index = await fetch(`${engine.url}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('<div id="root">');
    expect((await fetch(`${engine.url}/agents/seo`)).headers.get("content-type")).toContain("text/html");
    expect((await fetch(`${engine.url}${P}/no-such-route`, { headers: { authorization: `Bearer ${engine.token}` } })).status).toBe(404);

    // Shutdown over HTTP stops the engine; stop() afterwards is a no-op.
    expect((await calls.shutdown()).status).toBe(200);
    await waitFor("the engine to stop", async () => {
      try {
        await fetch(`${engine.url}${P}/health`);
        return undefined;
      } catch {
        return true;
      }
    });
    await engine.stop();
    expect(ctx.net.blocked).toEqual([]);
  }, 120_000);
});
