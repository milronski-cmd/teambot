// Hits every route of the HTTP API (packages/contracts/src/api.ts) and the live routes over real HTTP against a
// running engine, as the dashboard and as a paired phone, and checks every 2xx body against its response schema.
// It changes data: run it against a scratch engine (serve-scripted.ts), never against a real home.
//
//   node apps/server/test/e2e/route-sweep.ts <baseUrl> <sessionToken>
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Api, API_PREFIX } from "@teambot/contracts";

const base = process.argv[2]!;
const token = process.argv[3]!;
const P = `${base}${API_PREFIX}`;
const iso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Init = { method?: string; json?: unknown; anon?: boolean; bearer?: string; headers?: Record<string, string>; raw?: string };
const req = (path: string, init: Init = {}) =>
  fetch(`${P}${path}`, {
    method: init.method ?? (init.json !== undefined || init.raw !== undefined ? "POST" : "GET"),
    headers: {
      ...(init.anon ? {} : { authorization: `Bearer ${init.bearer ?? token}` }),
      ...(init.json !== undefined || init.raw !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.raw !== undefined ? { body: init.raw } : {}),
  });
const json = async <T = any>(path: string, init?: Init): Promise<T> => {
  const r = await req(path, init);
  const text = await r.text();
  if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} -> ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
};
async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false>, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

const results: { key: string; method: string; path: string; status: number; schema: string; note?: string }[] = [];
const done = new Set<string>();
async function check(key: keyof typeof Api, call: () => Promise<Response>, note?: string) {
  const route = Api[key];
  let status = 0;
  let schema = "-";
  let body = "";
  try {
    const r = await call();
    status = r.status;
    body = await r.text();
    if (r.ok) {
      const parsed = route.response.safeParse(body ? JSON.parse(body) : undefined);
      schema = parsed.success ? "ok" : `MISMATCH ${JSON.stringify(parsed.error.issues.slice(0, 2))}`;
    } else schema = `error ${body.slice(0, 160)}`;
  } catch (err) {
    schema = `THREW ${err instanceof Error ? err.message : String(err)}`;
  }
  done.add(key);
  results.push({ key, method: route.method, path: route.path, status, schema, ...(note ? { note } : {}) });
  return body;
}

// ── setup ──
const agents = await json<{ agent: any }[]>("/agents");
const chief = agents.find((a) => a.agent.isChiefOfStaff)!.agent;
const seo = await json("/templates/seo/install", { json: {} }).catch(async () => (await json<any>("/agents/seo")));
const chat = await json<{ run: any; threadId: string }>("/chat", { json: { text: "Hoi, hoe gaat het?" } });
await waitFor("chat reply", async () => (await json<any[]>(`/threads/${chat.threadId}/messages`)).some((m) => m.role === "agent"));
const assign = await json<any>("/tasks", { json: { text: "Verbeter de homepage-titel van example.nl", attachments: [] } });
const approval = await waitFor("approval", async () => (await json<any[]>("/approvals")).find((a: any) => a.status === "pending" && a.kind === "tool-call"));
const skillDir = mkdtempSync(join(tmpdir(), "tb5-verify-skill-"));
process.on("exit", () => rmSync(skillDir, { recursive: true, force: true }));
mkdirSync(join(skillDir, "meeting-notes"));
writeFileSync(join(skillDir, "meeting-notes", "SKILL.md"), "---\nname: meeting-notes\ndescription: Write short meeting notes with decisions and owners. Use after a meeting.\n---\n\n# Meeting notes\n\n1. Decisions first.\n2. One owner per action.\n");

const goal = { id: "gol_verify_traffic", title: "Meer verkeer", kpis: [{ id: "kpi_verify_clicks", name: "Klikken", target: 2000, measure: "gsc:clicks site=example.nl 28d" }], createdAt: iso(), updatedAt: iso() };
const login = { id: "lgn_verify_api", label: "Voorbeeld-API", service: "example-api", kind: "api-key", sites: [], allowedAgentIds: [seo.id], concurrency: "parallel", status: "ok", createdAt: iso() };
const routine = { id: "rtn_verify_hook", name: "Formulier binnen", agentId: seo.id, trigger: { kind: "webhook", path: "forms/contact", token: "verify-hook-token-0123456789" }, instruction: "Verwerk het formulier.", createdAt: iso() };
const memoryItem = { id: "mem_verify_tone", kind: "fact", scope: { level: "global" }, content: "Schrijf kort en zonder jargon.", source: { kind: "user", at: iso() }, createdAt: iso(), updatedAt: iso() };
const team = { id: "team_verify_marketing", name: "Marketing", createdAt: iso() };
const watcher = { id: "wat_verify_blog", kind: "rss", target: "https://example.com/feed.xml", agentIds: [seo.id] };
const mcpConfig = { id: "files", label: "Bestanden", transport: { kind: "stdio", command: "node", args: ["--version"] }, enabled: false };

// ── system ──
await check("health", () => req("/health", { anon: true }));
await check("session", () => req("/session", { anon: true }));
await check("today", () => req("/today"));
await check("presence", () => req("/presence", { json: { idleSeconds: 3, locked: false } }));
// ── agents ──
await check("listAgents", () => req("/agents"));
await check("getAgent", () => req(`/agents/${seo.id}`));
await check("draftAgent", () => req("/agents/draft", { json: { description: "Iemand die elke ochtend nieuwe reviews leest" } }));
await check("templates", () => req("/templates"));
await check("installTemplate", () => req("/templates/agenda/install", { json: { overrides: { name: "Agenda" } } }));
await check("saveAgent", () => req(`/agents/${seo.id}`, { method: "PUT", json: { ...seo, description: "Zoekmachines en titels" } }));
await check("deleteAgent", async () => req(`/agents/${(await json<any>("/agents/agenda")).id}`, { method: "DELETE" }));
await check("listTeams", () => req("/teams"));
await check("saveTeam", () => req(`/teams/${team.id}`, { method: "PUT", json: team }));
// ── chat & runs ──
await check("chat", () => req("/chat", { json: { text: "Nog een vraag", threadId: chat.threadId } }));
await check("threads", () => req(`/threads?agentId=${chief.id}`));
await check("messages", () => req(`/threads/${chat.threadId}/messages`));
await check("listRuns", () => req(`/runs?agentId=${chief.id}&limit=10`));
await check("getRun", () => req(`/runs/${chat.run.id}`));
const longRun = await json<{ run: any }>("/chat", { json: { text: "Schrijf een lang antwoord" } });
await check("steer", () => req(`/runs/${longRun.run.id}/steer`, { json: { text: "Kort graag." } }), "run may have finished already (409/404 acceptable)");
await check("stopRun", () => req(`/runs/${longRun.run.id}/stop`, { method: "POST" }));
// ── tasks & goals ──
await check("submitTask", () => req("/tasks", { json: { text: "Controleer de laadsnelheid van de homepage", toAgentId: seo.id, attachments: [] } }));
await check("listTasks", () => req("/tasks?status=queued,running,waiting-user,waiting-approval,done"));
await check("getTask", () => req(`/tasks/${assign.id}`));
const pausable = await json<any>("/tasks", { json: { text: "Iets dat kan wachten", toAgentId: seo.id, attachments: [] } });
await check("taskAction", () => req(`/tasks/${pausable.id}/pause`, { json: {} }));
await check("taskAction", () => req(`/tasks/${pausable.id}/resume`, { method: "POST" }));
await check("taskAction", () => req(`/tasks/${pausable.id}/cancel`, { method: "POST" }));
await check("answerTask", () => req(`/tasks/${pausable.id}/answer`, { json: { text: "Gebruik november." } }), "task not waiting-user: expected 409");
await check("saveGoal", () => req(`/goals/${goal.id}`, { method: "PUT", json: goal }));
await check("listGoals", () => req("/goals"));
await check("goalReadings", () => req(`/goals/${goal.id}/readings`));
await check("deleteGoal", () => req(`/goals/${goal.id}`, { method: "DELETE" }));
// ── approvals, decisions ──
await check("approvals", () => req("/approvals"));
await check("decide", () => req(`/approvals/${approval.id}`, { json: { approve: true, scope: "once" } }));
await check("approvals", () => req("/approvals?status=decided&limit=5"), "recently decided ones, the decided approval first");
await check("decisions", () => req("/decisions"));
await check("decisions", () => req("/decisions?status=proposed"));
await check("changes", () => req("/changes"));
await check("changeStats", () => req(`/changes/stats?agentId=${chief.id}&since=2026-01-01T00:00:00.000Z`));
// ── memory ──
await check("memorySave", () => req(`/memory/items/${memoryItem.id}`, { method: "PUT", json: memoryItem }));
await check("memorySearch", () => req("/memory/search", { json: { query: "jargon", limit: 5 } }));
await check("memorySearch", () => req("/memory/search", { json: { query: "" } }));
await check("memoryItem", () => req(`/memory/items/${memoryItem.id}`));
await check("memoryHistory", () => req(`/memory/items/${memoryItem.id}/history`));
await check("memoryForget", () => req(`/memory/items/${memoryItem.id}`, { method: "DELETE" }));
const journal = await json<any[]>("/memory/journal");
await check("memoryJournal", () => req("/memory/journal"));
const forgetEntry = journal.find((j) => j.itemId === memoryItem.id && /forget|delete/.test(j.op));
await check("memoryUndo", () => req(`/memory/journal/${forgetEntry?.id ?? "jrn_missing"}/undo`, { method: "POST" }), `undo of ${forgetEntry?.op}: 409 expected, forgetting is final`);
await check("memoryItem", () => req(`/memory/items/${memoryItem.id}`), "forgotten item stays gone: 404 expected");
await check("memoryUndoBatch", () => req(`/memory/batches/bat_none/undo`, { method: "POST" }), "no such batch: 404 expected");
// ── skills ──
await check("skills", () => req("/skills"));
await check("skill", () => req("/skills/domain-choice"));
await check("installSkill", () => req("/skills/install", { json: { kind: "file", ref: join(skillDir, "meeting-notes") } }));
await check("skillAction", () => req("/skills/domain-choice/disable", { method: "POST" }));
await check("skillAction", () => req("/skills/domain-choice/enable", { method: "POST" }));
// ── knowledge ──
await check("knowledge", () => req("/knowledge?q=seo"));
await check("saveWatcher", () => req(`/knowledge/watchers/${watcher.id}`, { method: "PUT", json: watcher }));
await check("watchers", () => req("/knowledge/watchers"));
await check("deleteWatcher", () => req(`/knowledge/watchers/${watcher.id}`, { method: "DELETE" }));
await check("forwardLink", () => req("/knowledge/forward", { json: { url: `${base}/api/v1/health` } }), "loopback link (no internet in this check)");
await check("learning", () => req("/learning"));
await check("learningAction", () => req("/learning/lrn_none/approve", { method: "POST" }), "no proposal: expected 404");
// ── routines ──
await check("saveRoutine", () => req(`/routines/${routine.id}`, { method: "PUT", json: routine }));
await check("routines", () => req("/routines"));
await check("calendar", () => req(`/routines/calendar?from=${encodeURIComponent(iso())}&to=${encodeURIComponent(new Date(Date.now() + 7 * 86400000).toISOString())}`));
await check("jobs", () => req("/jobs?limit=20"));
await check("hook", () => req("/hooks/forms/contact", { anon: true, json: { name: "Test" }, headers: { "x-teambot-hook-token": routine.trigger.token } }));
await check("deleteRoutine", () => req(`/routines/${routine.id}`, { method: "DELETE" }));
// ── logins, computers ──
await check("saveLogin", () => req(`/logins/${login.id}`, { method: "PUT", json: login }));
await check("logins", () => req("/logins"));
await check("setLoginSecret", () => req(`/logins/${login.id}/secret`, { method: "PUT", json: { secret: { apiKey: "sk-verify-0123456789" } } }));
await check("loginStation", () => req(`/logins/${login.id}/station`, { method: "POST" }), "api-key login: no browser sign-in (400 expected; a visible browser is not opened here)");
await check("finishLoginStation", () => req(`/logins/${login.id}/station/finish`, { method: "POST" }), "no station open");
await check("cancelLoginStation", () => req(`/logins/${login.id}/station/cancel`, { method: "POST" }));
await check("computers", () => req("/computers"));
await check("host", () => req("/host"));
await check("hostAllow", () => req("/host/allow", { json: { ms: 1000 } }));
await check("hostStop", () => req("/host/stop", { method: "POST" }));
// ── providers, settings, mcp, audit ──
await check("providers", () => req("/providers"));
await check("setProviderKey", () => req("/providers/verifyprov/key", { method: "PUT", json: { key: "sk-verify-0123456789abcdef" } }));
const settings = await json<any>("/settings");
await check("settings", () => req("/settings"));
await check("saveSettings", () => req("/settings", { method: "PUT", json: settings }));
await check("saveMcpServer", () => req(`/mcp/servers/${mcpConfig.id}`, { method: "PUT", json: mcpConfig }));
await check("mcpServers", () => req("/mcp/servers"));
await check("mcpSignIn", () => req(`/mcp/servers/${mcpConfig.id}/auth`, { method: "POST" }), "stdio server has no OAuth: 400 expected");
await check("deleteMcpServer", () => req(`/mcp/servers/${mcpConfig.id}`, { method: "DELETE" }));
await check("audit", () => req("/audit?from=0"));
await check("auditVerify", () => req("/audit/verify"));
await check("evalsLatest", () => req("/evals/latest"));
await check("licenses", () => req("/licenses"));
// ── devices & channels (the iPhone path) ──
const codeBody = await check("pairingCode", () => req("/devices/pairing-code", { json: { purpose: "device" } }));
const code = JSON.parse(codeBody).code as string;
const pairedBody = await check("pair", () => req("/devices/pair", { anon: true, json: { code, name: "iPhone van de tester", platform: "ios", pushToken: "a".repeat(64) } }));
const paired = JSON.parse(pairedBody) as { device: { id: string }; token: string };
const dev = paired.token;
await check("devices", () => req("/devices"));
await check("setPushToken", () => req(`/devices/${paired.device.id}/push-token`, { method: "PUT", bearer: dev, json: { pushToken: "b".repeat(64) } }), "with the device token");
await check("pushKey", () => req("/devices/push-key"));
await check("channels", () => req("/channels"));
await check("channelSenders", () => req("/channels/senders"));
await check("revokeSender", () => req("/channels/senders/telegram/12345", { method: "DELETE" }), "no sender: 404 expected");

const phone: { route: string; status: number; schema: string }[] = [];
for (const [key, path, init] of [
  ["today", "/today", {}],
  ["approvals", "/approvals", {}],
  ["listTasks", "/tasks", {}],
  ["decisions", "/decisions", {}],
  ["providers", "/providers", {}],
  ["chat", "/chat", { json: { text: "Vanaf de telefoon: hoe staat het ervoor?" } }],
  ["submitTask", "/tasks", { json: { text: "Vanaf de telefoon: kijk naar de laadtijd", attachments: [] } }],
  ["saveSettings", "/settings", { method: "PUT", json: settings }],
  ["shutdown", "/system/shutdown", { method: "POST" }],
] as [keyof typeof Api, string, Init][]) {
  const r = await req(path, { ...init, bearer: dev });
  const text = await r.text();
  const parsed = r.ok ? Api[key].response.safeParse(JSON.parse(text)) : undefined;
  phone.push({ route: `${init.method ?? (init.json ? "POST" : "GET")} ${path}`, status: r.status, schema: parsed ? (parsed.success ? "ok" : "MISMATCH") : text.slice(0, 120) });
}

// SSE with the device token (query param, as EventSource cannot send headers) and with the session token
async function sse(label: string, url: string, headers: Record<string, string> = {}) {
  const ctl = new AbortController();
  const r = await fetch(url, { headers, signal: ctl.signal });
  let got = "";
  if (r.ok && r.body) {
    const reader = r.body.getReader();
    const t = setTimeout(() => ctl.abort(), 2500);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        got += new TextDecoder().decode(value);
        if (got.includes("\n\n") && got.includes("data:")) break;
      }
    } catch {}
    clearTimeout(t);
    ctl.abort();
  }
  const first = got.split("\n").find((l) => l.startsWith("data:"));
  return { label, status: r.status, type: r.headers.get("content-type"), firstEvent: first ? JSON.parse(first.slice(5)).type : "(none)" };
}
const live = [
  await sse("events, device token in query", `${P}/events?since=0&access_token=${encodeURIComponent(dev)}`),
  await sse("events, device bearer", `${P}/events?since=0`, { authorization: `Bearer ${dev}` }),
  await sse("events, session bearer, types filter", `${P}/events?since=0&types=task.created,approval.requested`, { authorization: `Bearer ${token}` }),
  await sse("events, no token", `${P}/events`),
];
const mjpeg = await fetch(`${P}/computers/${seo.id}/live?access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(3000) }).then((r) => ({ status: r.status, type: r.headers.get("content-type") }), (e) => ({ status: 0, type: String(e) }));
const station = await fetch(`${P}/logins/${login.id}/station/live?access_token=${encodeURIComponent(dev)}`, { signal: AbortSignal.timeout(3000) }).then((r) => ({ status: r.status, type: r.headers.get("content-type") }), (e) => ({ status: 0, type: String(e) }));

await check("revokeDevice", () => req(`/devices/${paired.device.id}`, { method: "DELETE" }));
const afterRevoke = (await req("/today", { bearer: dev })).status;
await check("stopAll", () => req("/stop-all", { method: "POST" }));
await check("resumeAll", () => req("/resume-all", { method: "POST" }));

const missing = Object.keys(Api).filter((k) => !done.has(k) && k !== "shutdown");
console.log(JSON.stringify({ results, phone, live, mjpeg, station, afterRevoke, missing }, null, 1));
