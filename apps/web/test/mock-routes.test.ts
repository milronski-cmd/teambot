import { describe, expect, it } from "vitest";
import { Api, type TeamBotEvent } from "@teambot/contracts";
import type { ApiKey } from "../src/api/client.ts";
import { callApi } from "../src/api/hooks.ts";
import { createMockBackend } from "../src/mock/backend.ts";

const now = () => new Date("2026-12-09T09:30:00.000Z");
const at = "2026-12-09T09:30:00.000Z";

/** One valid request per route; the client validates the input and parses every response against the contract. */
const INPUTS: Record<ApiKey, unknown> = {
  health: undefined,
  hello: undefined,
  session: undefined,
  today: undefined,
  stopAll: {},
  resumeAll: {},
  shutdown: {},
  network: undefined,
  presence: { body: { idleSeconds: 600, locked: false, at } },
  listAgents: undefined,
  getAgent: { params: { id: "agt_sven" } },
  draftAgent: { body: { description: "Iemand die elke week de linkprofielen controleert" } },
  saveAgent: { params: { id: "agt_rik" }, body: undefined },
  deleteAgent: { params: { id: "agt_eva" } },
  listTeams: undefined,
  saveTeam: { params: { id: "tem_new" }, body: { id: "tem_new", name: "Nieuw", createdAt: at } },
  templates: undefined,
  installTemplate: { params: { slug: "seo" }, body: {} },
  chat: { body: { text: "Hoe gaat het?" } },
  threads: { query: {} },
  messages: { params: { id: "thr_week" } },
  listRuns: { query: {} },
  steer: undefined,
  stopRun: { params: { id: "run_leads" } },
  getRun: { params: { id: "run_compet" } },
  submitTask: { body: { text: "Controleer de sitemap" } },
  listTasks: { query: {} },
  getTask: { params: { id: "tsk_audit" } },
  taskAction: { params: { id: "tsk_rewrite", action: "pause" } },
  answerTask: { params: { id: "tsk_compet" }, body: { text: "Alleen Nederlandse" } },
  listGoals: undefined,
  saveGoal: { params: { id: "gol_new" }, body: { id: "gol_new", title: "Nieuw doel", createdAt: at, updatedAt: at } },
  deleteGoal: { params: { id: "gol_inbox" } },
  goalReadings: { params: { id: "gol_leads" } },
  approvals: undefined,
  decide: { params: { id: "apr_spend" }, body: { approve: false } },
  decisions: { query: {} },
  changes: { query: {} },
  changeStats: { query: {} },
  memorySearch: { body: { query: "" } },
  memoryItem: { params: { id: "mem_sites" } },
  memoryHistory: { params: { id: "mem_sites" } },
  memorySave: undefined,
  memoryForget: { params: { id: "mem_vol" } },
  memoryJournal: undefined,
  memoryUndo: { params: { id: "jrn_4" } },
  memoryUndoBatch: { params: { id: "bat_night" } },
  skills: undefined,
  skill: { params: { id: "seo-audit" } },
  installSkill: { body: { kind: "github", ref: "https://github.com/example/link-check" } },
  skillAction: { params: { id: "meta-titels", action: "promote" } },
  knowledge: { query: {} },
  watchers: undefined,
  saveWatcher: { params: { id: "wch_new" }, body: { id: "wch_new", kind: "rss", target: "https://example.com/feed" } },
  deleteWatcher: { params: { id: "wch_reddit" } },
  forwardLink: { body: { url: "https://github.com/example/new-skill" } },
  learning: undefined,
  learningAction: { params: { id: "lrn_region", action: "approve" } },
  routines: undefined,
  saveRoutine: { params: { id: "rtn_new" }, body: { id: "rtn_new", name: "Nieuw", agentId: "agt_sven", trigger: { kind: "cron", expr: "0 9 * * 1" }, instruction: "Doe iets", createdAt: at } },
  deleteRoutine: { params: { id: "rtn_week" } },
  calendar: { query: { from: "2026-12-07T00:00:00.000Z", to: "2026-12-14T00:00:00.000Z" } },
  jobs: { query: {} },
  hook: { params: { path: "nothing-here" }, body: {} },
  logins: undefined,
  saveLogin: { params: { id: "lgn_new" }, body: { id: "lgn_new", label: "Nieuw", service: "wordpress", kind: "browser-session", sites: ["example.com"], createdAt: at } },
  setLoginSecret: { params: { id: "lgn_dfs" }, body: { secret: { apiKey: "x" } } },
  loginStation: { params: { id: "lgn_wp" } },
  finishLoginStation: { params: { id: "lgn_wp" } },
  cancelLoginStation: { params: { id: "lgn_wp" } },
  computers: undefined,
  host: undefined,
  hostAllow: { body: { ms: 60_000 } },
  hostStop: {},
  providers: undefined,
  setProviderKey: { params: { id: "google" }, body: { key: "k" } },
  settings: undefined,
  saveSettings: undefined,
  embeddingModel: undefined,
  downloadEmbeddingModel: undefined,
  mcpServers: undefined,
  saveMcpServer: { params: { id: "fs" }, body: { id: "fs", label: "Bestanden", transport: { kind: "stdio", command: "npx" }, enabled: true } },
  deleteMcpServer: { params: { id: "bestanden" } },
  mcpSignIn: { params: { id: "github" } },
  audit: { query: {} },
  auditVerify: undefined,
  evalsLatest: undefined,
  licenses: undefined,
  pairingCode: { body: { purpose: "device" } },
  pair: undefined,
  devices: undefined,
  revokeDevice: { params: { id: "dev_laptop" } },
  setPushToken: { params: { id: "dev_laptop" }, body: { pushToken: "web-push-subscription" } },
  dashboardSession: {},
  setApnsKey: { body: { key: "-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----" } },
  pushTest: {},
  pushKey: undefined,
  channels: undefined,
  channelSenders: undefined,
  revokeSender: { params: { channel: "telegram", senderId: "771940" } },
};

describe("mock backend routes", () => {
  it("covers every route of the Api table", () => {
    expect(Object.keys(INPUTS).sort()).toEqual(Object.keys(Api).sort());
  });

  it("answers every route with a response that matches the contract", async () => {
    const mock = createMockBackend({ now });
    const { api } = mock;
    const inputs = { ...INPUTS } as Record<ApiKey, unknown>;
    inputs.saveAgent = { params: { id: "agt_rik" }, body: await api.call("getAgent", { params: { id: "agt_rik" } }) };
    const item = await api.call("memoryItem", { params: { id: "mem_profile" } });
    inputs.memorySave = { params: { id: item.id }, body: { ...item, pinned: true } };
    const settings = await api.call("settings");
    // Saved before setApnsKey and pushTest (table order), so the test notification has what it needs.
    inputs.saveSettings = { body: { ...settings, push: { apns: { keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "app.teambot.companion", hasKey: false } }, embeddings: { allowModelDownload: true } } };
    const code = await api.call("pairingCode", { body: { purpose: "device" } });
    inputs.pair = { body: { code: code.code, name: "Tablet", platform: "android" } };
    const { run } = await api.call("chat", { body: { text: "Lang verhaal graag" } });
    inputs.steer = { params: { id: run.id }, body: { text: "Korter graag" } };
    // The kill switch pauses every task, so it goes last (answerTask needs a task that still waits).
    const last: ApiKey[] = ["stopAll", "resumeAll"];
    const keys = [...(Object.keys(Api) as ApiKey[]).filter((k) => !last.includes(k)), ...last];
    for (const key of keys) {
      await expect(callApi(api, key, inputs[key] as never), key).resolves.not.toThrow();
    }
    await mock.idle();
  });
});

describe("mock backend behaviour", () => {
  const collect = (mock: ReturnType<typeof createMockBackend>) => {
    const events: TeamBotEvent[] = [];
    mock.bus.subscribe((e) => events.push(e));
    return events;
  };

  it("kill switch: pauses work, stops runs, releases computers, refuses new work until resumed", async () => {
    const mock = createMockBackend({ now });
    const events = collect(mock);
    const result = await mock.api.call("stopAll", {});
    expect(result.ok).toBe(true);
    expect(result.pausedTasks.length).toBeGreaterThan(0);
    expect(result.releasedComputers).toContain("cmp_sven");
    expect((await mock.api.call("host")).stoppedUntil).toBeDefined();
    expect(events.some((e) => e.type === "host.control")).toBe(true);
    await expect(mock.api.call("submitTask", { body: { text: "x" } })).rejects.toMatchObject({ status: 409, code: "halted" });
    await mock.api.call("resumeAll", {});
    await expect(mock.api.call("submitTask", { body: { text: "x" } })).resolves.toMatchObject({ status: "queued" });
  });

  it("steers a streaming reply and refuses to steer a finished run", async () => {
    const mock = createMockBackend({ now, streamDelayMs: 1 });
    const events = collect(mock);
    const { run } = await mock.api.call("chat", { body: { text: "Wat kostte het vandaag?" } });
    await mock.api.call("steer", { params: { id: run.id }, body: { text: "alleen Sven" } });
    await mock.idle();
    const text = events.filter((e) => e.type === "run.text" && e.runId === run.id).map((e) => (e.type === "run.text" ? e.data.delta : "")).join("");
    expect(text).toContain("Bijgestuurd: alleen Sven");
    await expect(mock.api.call("steer", { params: { id: run.id }, body: { text: "nog iets" } })).rejects.toMatchObject({ status: 409 });
    const trace = await mock.api.call("getRun", { params: { id: run.id } });
    expect(trace.events.some((e) => e.type === "run.finished")).toBe(true);
  });

  it("answers a waiting task: the run report carries the question, the answer resumes the task", async () => {
    const mock = createMockBackend({ now });
    const detail = await mock.api.call("getTask", { params: { id: "tsk_compet" } });
    expect(detail.runs.find((r) => r.report?.question)?.report?.question?.options).toEqual(["Alleen Nederlandse", "Ook Belgische"]);
    const task = await mock.api.call("answerTask", { params: { id: "tsk_compet" }, body: { text: "Ook Belgische" } });
    expect(task.status).toBe("running");
    const thread = await mock.api.call("messages", { params: { id: "thr_rik" } });
    expect(thread.at(-1)).toMatchObject({ role: "user", text: "Ook Belgische" });
    await expect(mock.api.call("answerTask", { params: { id: "tsk_compet" }, body: { text: "nog eens" } })).rejects.toMatchObject({ status: 409 });
    expect((await mock.api.call("getTask", { params: { id: "tsk_audit" } })).steps.map((s) => s.step)).toEqual(["understand", "research", "plan", "delegate"]);
  });

  it("undoes a whole night of memory changes as one batch", async () => {
    const mock = createMockBackend({ now });
    const before = await mock.api.call("memoryItem", { params: { id: "mem_sites" } });
    const res = await mock.api.call("memoryUndoBatch", { params: { id: "bat_night" } });
    expect(res).toEqual({ undone: 2, failed: [] });
    expect((await mock.api.call("memoryItem", { params: { id: "mem_sites" } })).confidence).not.toBe(before.confidence);
    const again = await mock.api.call("memoryUndoBatch", { params: { id: "bat_night" } });
    expect(again.undone).toBe(0);
    expect(again.failed).toHaveLength(2);
  });

  it("keeps a real hash chain in the audit log and reports the anti-busy rate", async () => {
    const mock = createMockBackend({ now });
    await mock.api.call("hostStop", {});
    expect(await mock.api.call("auditVerify")).toEqual({ ok: true });
    const log = await mock.api.call("audit", { query: {} });
    for (let i = 1; i < log.length; i++) expect(log[i]!.prevHash).toBe(log[i - 1]!.hash);
    const stats = await mock.api.call("changeStats", { query: {} });
    expect(stats.rejectedBy).toMatchObject({ cooldown: 1, "not-needed": 1 });
    expect(stats.busyRate).toBeGreaterThan(0);
  });

  it("deletes an agent: its reports move up, grants are cleared, the chief of staff stays", async () => {
    const mock = createMockBackend({ now });
    const events = collect(mock);
    await mock.api.call("deleteAgent", { params: { id: "agt_sven" } });
    expect((await mock.api.call("getAgent", { params: { id: "agt_noor" } })).reportsTo).toBe("agt_mila");
    expect((await mock.api.call("logins")).find((l) => l.id === "lgn_wp")!.allowedAgentIds).not.toContain("agt_sven");
    expect(events.some((e) => e.type === "agent.removed" && e.agentId === "agt_sven")).toBe(true);
    await expect(mock.api.call("deleteAgent", { params: { id: "agt_mila" } })).rejects.toMatchObject({ status: 409 });
  });

  it("MCP: refuses the reserved id and connects after an OAuth sign-in", async () => {
    const mock = createMockBackend({ now });
    const events = collect(mock);
    await expect(mock.api.call("saveMcpServer", { params: { id: "teambot" }, body: { id: "teambot", label: "x", transport: { kind: "stdio", command: "x" }, enabled: true } })).rejects.toMatchObject({ status: 400 });
    const r = await mock.api.call("mcpSignIn", { params: { id: "github" } });
    expect(r.authorizationUrl).toMatch(/^https:\/\//);
    await new Promise((res) => setTimeout(res, 5));
    expect(events.find((e) => e.type === "mcp.status")).toMatchObject({ data: { id: "github", state: "connected" } });
  });

  it("pairs a device once per code and announces it", async () => {
    const mock = createMockBackend({ now });
    const events = collect(mock);
    const { code } = await mock.api.call("pairingCode", {});
    await expect(mock.api.call("pair", { body: { code: "WRONGCODE", name: "x", platform: "web" } })).rejects.toMatchObject({ status: 401 });
    const { device } = await mock.api.call("pair", { body: { code, name: "Tablet", platform: "android" } });
    expect(events.find((e) => e.type === "pairing.changed")).toMatchObject({ data: { purpose: "device", id: device.id, state: "paired" } });
    await expect(mock.api.call("pair", { body: { code, name: "Tablet 2", platform: "android" } })).rejects.toMatchObject({ status: 401 });
  });

  it("reports a channel as broken until its secret is set", async () => {
    const mock = createMockBackend({ now });
    const settings = await mock.api.call("settings");
    await mock.api.call("saveSettings", { body: { ...settings, channels: { ...settings.channels, telegram: { enabled: true, loginId: "lgn_new_bot", takesNotifications: true } } } });
    await mock.api.call("saveLogin", { params: { id: "lgn_new_bot" }, body: { id: "lgn_new_bot", label: "Bot", service: "telegram", kind: "api-key", createdAt: at } });
    expect((await mock.api.call("channels")).find((c) => c.kind === "telegram")).toMatchObject({ state: "error" });
    await mock.api.call("setLoginSecret", { params: { id: "lgn_new_bot" }, body: { secret: { token: "123:abc" } } });
    expect((await mock.api.call("channels")).find((c) => c.kind === "telegram")).toMatchObject({ state: "running" });
  });

  it("login station only opens for browser sessions with a site", async () => {
    const mock = createMockBackend({ now });
    const events = collect(mock);
    await expect(mock.api.call("loginStation", { params: { id: "lgn_dfs" } })).rejects.toMatchObject({ status: 409 });
    const { viewUrl } = await mock.api.call("loginStation", { params: { id: "lgn_wp" } });
    expect(viewUrl).toBe("/api/v1/logins/lgn_wp/station/live");
    expect(await mock.api.call("finishLoginStation", { params: { id: "lgn_wp" } })).toEqual({ saved: true, status: "ok" });
    expect(events.filter((e) => e.type === "login.station").map((e) => (e.type === "login.station" ? e.data.state : ""))).toEqual(["open", "saved"]);
  });

  it("adds a custom OpenAI-compatible provider through the settings", async () => {
    const mock = createMockBackend({ now });
    const settings = await mock.api.call("settings");
    await mock.api.call("saveSettings", {
      body: { ...settings, providers: { ...settings.providers, deepseek: { enabled: true, label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", compatible: "openai", hasKey: false } } },
    });
    expect((await mock.api.call("providers")).find((p) => p.id === "deepseek")).toMatchObject({ state: "no-key", available: false });
    await mock.api.call("setProviderKey", { params: { id: "deepseek" }, body: { key: "sk-test" } });
    expect((await mock.api.call("providers")).find((p) => p.id === "deepseek")).toMatchObject({ state: "ok", available: true });
  });
});
