import {
  AgentDefinition,
  Approval,
  Task,
  SkillMeta,
  newId,
  type AgentStatus,
  type MemoryItem,
  type Message,
  type Run,
  type TeamBotEvent,
  type Thread,
} from "@teambot/contracts";
import { ApiError, createApiClient, type ApiClient, type ApiKey, type ApiRequest, type Transport } from "../api/client.ts";
import type { LiveEvents } from "../live/events.ts";
import { cronTimes } from "../lib/cron.ts";
import { goalProgress } from "../lib/kpi.ts";
import { MemoryBus, memoryLiveEvents } from "./bus.ts";
import { demoReply } from "./replies.ts";
import { seed } from "./seed.ts";

export interface MockBackendDeps {
  /** Clock for timestamps (tests pin it). */
  now?: () => Date;
  /** Simulated network latency per request in ms. Default 0. */
  latencyMs?: number;
  /** Delay between streamed reply chunks in ms. Default 0 (next macrotask). */
  streamDelayMs?: number;
  /** Small periodic status changes so the dashboard looks alive. Default false. */
  ambient?: boolean;
}

export interface MockBackend {
  api: ApiClient;
  events: LiveEvents;
  bus: MemoryBus;
  transport: Transport;
  /** Resolves when all streamed replies started so far have finished (for tests). */
  idle(): Promise<void>;
}

type Handler = (req: ApiRequest) => unknown;

const notFound = (key: ApiKey, what: string) => new ApiError(key, "http", 404, `${what} not found`);
const clone = <T>(v: T): T => structuredClone(v);

/**
 * In-memory implementation of the whole Api table, on the same contract types and with the same event semantics as
 * the server (EventBus, run.text deltas keyed by message id, message.created for the saved reply). For VITE_MOCK=1 and
 * component tests; the data is fictional demo data.
 */
export function createMockBackend(deps: MockBackendDeps = {}): MockBackend {
  const now = deps.now ?? (() => new Date());
  const iso = () => now().toISOString();
  const s = seed(now());
  const bus = new MemoryBus(now);
  const pending = new Set<Promise<void>>();
  const stopped = new Set<string>();
  let ambientTimer: ReturnType<typeof setInterval> | undefined;

  const statusOf = (agentId: string): AgentStatus =>
    s.statuses.find((x) => x.agentId === agentId) ?? { agentId, state: "idle", spentTodayUsd: 0 };
  const setStatus = (next: AgentStatus) => {
    const i = s.statuses.findIndex((x) => x.agentId === next.agentId);
    if (i >= 0) s.statuses[i] = next;
    else s.statuses.push(next);
    bus.publish({ type: "agent.status", agentId: next.agentId, data: next });
  };
  const agentById = (key: ApiKey, id: string) => {
    const a = s.agents.find((x) => x.id === id || x.slug === id);
    if (!a) throw notFound(key, "agent");
    return a;
  };
  const chief = () => s.agents.find((a) => a.isChiefOfStaff) ?? s.agents[0]!;
  const param = (req: ApiRequest, name: string) => req.params?.[name] ?? "";
  const body = <T>(req: ApiRequest) => req.body as T;
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const moneyFmt = new Intl.NumberFormat("nl-NL", { style: "currency", currency: "USD" });

  async function streamReply(run: Run, thread: Thread, text: string) {
    const messageId = newId("msg");
    const reply = demoReply(text, { costToday: moneyFmt.format(s.statuses.reduce((a, x) => a + x.spentTodayUsd, 0)) });
    const chunks = reply.text.match(/\S+\s*/g) ?? [reply.text];
    for (let i = 0; i < chunks.length; i += 3) {
      await wait(deps.streamDelayMs ?? 0);
      if (stopped.has(run.id)) break;
      bus.publish({ type: "run.text", agentId: run.agentId, runId: run.id, data: { delta: chunks.slice(i, i + 3).join(""), messageId } });
    }
    const wasStopped = stopped.has(run.id);
    const msg: Message = {
      id: messageId, threadId: thread.id, role: "agent", agentId: run.agentId, runId: run.id,
      text: wasStopped ? `${chunks.slice(0, 3).join("")}…` : reply.text, cards: wasStopped ? [] : reply.cards, at: iso(),
    };
    s.messages.push(msg);
    thread.updatedAt = msg.at;
    bus.publish({ type: "message.created", agentId: run.agentId, runId: run.id, data: msg });
    const usage = { inputTokens: 2400, outputTokens: Math.ceil(reply.text.length / 4), cachedInputTokens: 1800, costUsd: 0.004 };
    const done: Run = { ...run, status: wasStopped ? "stopped" : "succeeded", usage, endedAt: iso() };
    const ri = s.runs.findIndex((r) => r.id === run.id);
    if (ri >= 0) s.runs[ri] = done;
    bus.publish({ type: "run.usage", agentId: run.agentId, runId: run.id, data: usage });
    bus.publish({ type: "run.finished", agentId: run.agentId, runId: run.id, data: done });
    const st = statusOf(run.agentId);
    setStatus({ ...st, state: "idle", spentTodayUsd: Math.round((st.spentTodayUsd + usage.costUsd) * 1000) / 1000, detail: undefined, currentRunId: undefined } as AgentStatus);
  }

  const handlers: Record<ApiKey, Handler> = {
    health: () => ({ ok: true, version: "5.0.0-mock", uptimeSec: 3600 }),
    today: () => ({
      waitingForYou: s.approvals.filter((a) => a.status === "pending"),
      questions: s.messages.filter((m) => s.questionIds.includes(m.id)),
      goals: s.goals.filter((g) => g.status === "active").map((goal) => {
        const progress = goalProgress(goal);
        return progress === undefined ? { goal } : { goal, progress };
      }),
      agents: s.agents.map((agent) => ({ agent, status: statusOf(agent.id) })),
      costTodayUsd: Math.round(s.statuses.reduce((a, x) => a + x.spentTodayUsd, 0) * 100) / 100,
      recentResults: s.tasks.filter((t) => t.result).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 6),
      quietLines: s.quietLines,
    }),

    listAgents: () => s.agents.map((agent) => ({ agent, status: statusOf(agent.id) })),
    getAgent: (req) => agentById(req.key, param(req, "id")),
    draftAgent: (req) => {
      const description = body<{ description: string }>(req).description.trim();
      const names = ["Lotte", "Bram", "Fenna", "Joris", "Sanne", "Tijn", "Iris", "Mees"];
      const name = names.find((n) => !s.agents.some((a) => a.name === n)) ?? `Agent ${s.agents.length + 1}`;
      const role = (description.split(/[.,;:\n]/)[0] ?? description).slice(0, 48).trim() || "Specialist";
      const words = description.toLowerCase();
      const skills = s.skills.filter((sk) => sk.id.split("-").some((w) => w.length > 3 && words.includes(w))).map((sk) => sk.id);
      const c = chief();
      return AgentDefinition.parse({
        id: newId("agt"), slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, role: role.charAt(0).toUpperCase() + role.slice(1),
        description, instructions: `## Opdracht\n${description}\n\n## Werkwijze\n- Werk met bewijs en noem je bron.\n- Niets doen is een geldig antwoord.`,
        reportsTo: c.id, teamId: c.teamId, model: { primary: c.model.primary, fallback: c.model.fallback }, skills, autonomy: 1,
        budget: { usdPerDay: 1 }, createdAt: iso(), updatedAt: iso(),
      });
    },
    saveAgent: (req) => {
      const a = AgentDefinition.parse({ ...body<AgentDefinition>(req), updatedAt: iso() });
      const i = s.agents.findIndex((x) => x.id === a.id);
      if (i >= 0) s.agents[i] = a;
      else {
        s.agents.push(a);
        s.statuses.push({ agentId: a.id, state: "idle", spentTodayUsd: 0 });
      }
      bus.publish({ type: "agent.updated", agentId: a.id, data: a });
      return a;
    },
    deleteAgent: (req) => {
      const id = param(req, "id");
      if (s.agents.find((a) => a.id === id)?.isChiefOfStaff) throw new ApiError(req.key, "http", 409, "the chief of staff cannot be removed");
      s.agents = s.agents.filter((a) => a.id !== id);
      return { ok: true };
    },
    listTeams: () => s.teams,
    saveTeam: (req) => {
      const t = body<(typeof s.teams)[number]>(req);
      s.teams = [...s.teams.filter((x) => x.id !== t.id), t];
      return t;
    },
    templates: () => s.templates,

    chat: (req) => {
      const input = body<{ text: string; agentId?: string; threadId?: string }>(req);
      const agent = input.agentId ? agentById(req.key, input.agentId) : chief();
      let thread = input.threadId ? s.threads.find((t) => t.id === input.threadId) : undefined;
      if (!thread) {
        thread = { id: newId("thr"), agentId: agent.id, title: input.text.slice(0, 60), channel: "app", createdAt: iso(), updatedAt: iso() };
        s.threads.push(thread);
      }
      const userMsg: Message = { id: newId("msg"), threadId: thread.id, role: "user", text: input.text, cards: [], at: iso() };
      s.messages.push(userMsg);
      bus.publish({ type: "message.created", data: userMsg });
      const run: Run = {
        id: newId("run"), agentId: agent.id, threadId: thread.id, model: agent.model.primary, status: "running", skillsLoaded: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: iso(),
      };
      s.runs.push(run);
      bus.publish({ type: "run.started", agentId: agent.id, runId: run.id, data: run });
      setStatus({ ...statusOf(agent.id), state: "working", detail: "Beantwoordt je vraag", currentRunId: run.id });
      const p = streamReply(run, thread, input.text).finally(() => pending.delete(p));
      pending.add(p);
      return { run, threadId: thread.id };
    },
    threads: (req) => {
      const agentId = req.query?.agentId;
      return s.threads.filter((t) => !agentId || t.agentId === agentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    messages: (req) => s.messages.filter((m) => m.threadId === param(req, "id")).sort((a, b) => a.at.localeCompare(b.at)),
    steer: () => ({ ok: true }),
    stopRun: (req) => {
      stopped.add(param(req, "id"));
      return { ok: true };
    },
    getRun: (req) => {
      const run = s.runs.find((r) => r.id === param(req, "id"));
      if (!run) throw notFound(req.key, "run");
      const live = bus.since(0, Number.MAX_SAFE_INTEGER).filter((e: TeamBotEvent) => e.runId === run.id);
      return { run, events: [...(s.runEvents[run.id] ?? []), ...live] };
    },

    submitTask: (req) => {
      const a = body<{ text: string; toAgentId?: string; goalId?: string; type?: string; priority?: Task["priority"]; doneWhen?: string[] }>(req);
      const t = Task.parse({
        id: newId("tsk"), title: a.text.slice(0, 80), goal: a.text, type: a.type ?? "general", doneWhen: a.doneWhen ?? [],
        ownerAgentId: a.toAgentId ?? chief().id, createdBy: "user", goalId: a.goalId, priority: a.priority ?? "normal",
        createdAt: iso(), updatedAt: iso(),
      });
      s.tasks.push(t);
      bus.publish({ type: "task.created", agentId: t.ownerAgentId, taskId: t.id, data: t });
      return t;
    },
    listTasks: (req) => {
      const q = req.query ?? {};
      const statuses = q.status?.split(",");
      return s.tasks
        .filter((t) => (!q.agentId || t.ownerAgentId === q.agentId) && (!q.goalId || t.goalId === q.goalId) && (!statuses || statuses.includes(t.status)))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    getTask: (req) => {
      const task = s.tasks.find((t) => t.id === param(req, "id"));
      if (!task) throw notFound(req.key, "task");
      return { task, runs: s.runs.filter((r) => r.taskId === task.id), subtasks: s.tasks.filter((t) => t.parentTaskId === task.id) };
    },
    taskAction: (req) => {
      const task = s.tasks.find((t) => t.id === param(req, "id"));
      if (!task) throw notFound(req.key, "task");
      const action = param(req, "action");
      const next = action === "cancel" ? "cancelled" : action === "pause" ? "paused" : action === "resume" ? "queued" : undefined;
      if (!next) throw new ApiError(req.key, "http", 400, `unknown action ${action}`);
      task.status = next;
      task.updatedAt = iso();
      bus.publish({ type: "task.updated", agentId: task.ownerAgentId, taskId: task.id, data: task });
      return task;
    },

    listGoals: () => s.goals,
    saveGoal: (req) => {
      const g = { ...body<(typeof s.goals)[number]>(req), updatedAt: iso() };
      s.goals = [...s.goals.filter((x) => x.id !== g.id), g];
      return g;
    },
    goalReadings: (req) => s.readings.filter((r) => r.goalId === param(req, "id")),

    approvals: () => [...s.approvals].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    decide: (req) => {
      const a = s.approvals.find((x) => x.id === param(req, "id"));
      if (!a) throw notFound(req.key, "approval");
      if (a.status !== "pending") throw new ApiError(req.key, "http", 409, "already decided");
      const d = body<{ approve: boolean; scope: Approval["scope"] }>(req);
      const next = Approval.parse({ ...a, status: d.approve ? "approved" : "denied", scope: d.scope, decidedVia: "dashboard", decidedAt: iso() });
      s.approvals[s.approvals.indexOf(a)] = next;
      bus.publish({ type: "approval.resolved", agentId: next.agentId, taskId: next.taskId, data: next });
      const decisionId = typeof next.payload.decisionId === "string" ? next.payload.decisionId : undefined;
      const decision = decisionId ? s.decisions.find((x) => x.id === decisionId) : undefined;
      if (decision) {
        decision.status = d.approve ? "approved" : "rejected";
        decision.decidedBy = "user";
        bus.publish({ type: "decision.decided", agentId: next.agentId, data: decision });
      }
      const st = statusOf(next.agentId);
      if (st.state === "waiting-approval") setStatus({ ...st, state: d.approve ? "working" : "idle", detail: d.approve ? "Gaat verder na je akkoord" : undefined } as AgentStatus);
      return next;
    },
    decisions: () =>
      s.decisions.map((decision) => {
        const proposal = s.proposals.find((p) => p.id === decision.proposalId)!;
        const critique = s.critiques.find((c) => c.proposalId === proposal.id)!;
        return { decision, proposal, critique };
      }),
    changes: (req) => s.changes.filter((c) => !req.query?.resource || c.resource === req.query.resource),

    memorySearch: (req) => {
      const q = body<{ query: string; agentId?: string; kinds?: string[]; includeExpired?: boolean; limit?: number }>(req);
      const needle = q.query.trim().toLowerCase();
      const nowIso = iso();
      return s.memory
        .filter((m) => !q.kinds?.length || q.kinds.includes(m.kind))
        .filter((m) => q.includeExpired || (!m.supersededBy && (!m.validUntil || m.validUntil > nowIso)))
        .filter((m) => !q.agentId || m.scope.level !== "private" || m.scope.agentId === q.agentId)
        .filter((m) => !needle || `${m.title ?? ""} ${m.content} ${m.tags.join(" ")}`.toLowerCase().includes(needle))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, q.limit ?? 12)
        .map((item, i) => ({ item, score: Math.round((1 - i * 0.05) * 100) / 100, why: item.pinned ? "pinned" : needle ? "keyword" : "recent" }));
    },
    memoryItem: (req) => {
      const m = s.memory.find((x) => x.id === param(req, "id"));
      if (!m) throw notFound(req.key, "memory item");
      return m;
    },
    memorySave: (req) => {
      const next = { ...body<MemoryItem>(req), updatedAt: iso() };
      const i = s.memory.findIndex((x) => x.id === next.id);
      const before = i >= 0 ? s.memory[i] : undefined;
      if (i >= 0) s.memory[i] = next;
      else s.memory.push(next);
      s.journal.unshift({ id: newId("jrn"), op: before ? "update" : "create", itemId: next.id, ...(before ? { before } : {}), after: next, actor: "user", at: iso(), undone: false });
      bus.publish({ type: "memory.written", data: { itemId: next.id, op: before ? "update" : "create", kind: next.kind } });
      return next;
    },
    memoryForget: (req) => {
      const m = s.memory.find((x) => x.id === param(req, "id"));
      if (!m) throw notFound(req.key, "memory item");
      s.memory = s.memory.filter((x) => x.id !== m.id);
      s.journal.unshift({ id: newId("jrn"), op: "forget", itemId: m.id, before: m, actor: "user", at: iso(), undone: false });
      bus.publish({ type: "memory.written", data: { itemId: m.id, op: "forget", kind: m.kind } });
      return { ok: true };
    },
    memoryJournal: () => s.journal,
    memoryUndo: (req) => {
      const j = s.journal.find((x) => x.id === param(req, "id"));
      if (!j) throw notFound(req.key, "journal entry");
      if (j.undone) throw new ApiError(req.key, "http", 409, "already undone");
      s.memory = s.memory.filter((x) => x.id !== j.itemId);
      if (j.before) s.memory.push(j.before);
      j.undone = true;
      bus.publish({ type: "memory.written", data: { itemId: j.itemId, op: "undo", kind: (j.before ?? j.after)?.kind ?? "fact" } });
      return { ok: true };
    },

    skills: () => s.skills.map((meta) => {
      const stats = s.stats.find((x) => x.skillId === meta.id);
      return stats ? { meta, stats } : { meta };
    }),
    skill: (req) => {
      const meta = s.skills.find((x) => x.id === param(req, "id"));
      if (!meta) throw notFound(req.key, "skill");
      const stats = s.stats.find((x) => x.skillId === meta.id);
      const body = `---\nname: ${meta.id}\ndescription: ${meta.description}\n---\n\n# ${meta.name}\n\n${meta.description}\n\n## Stappen\n1. Haal eerst de data op; geen advies zonder bron.\n2. Vergelijk met de vorige meting.\n3. Meld alleen wat ertoe doet. Niets gevonden is een geldig resultaat.`;
      return stats ? { meta, body, stats } : { meta, body };
    },
    installSkill: (req) => {
      const src = body<{ kind: "github" | "url" | "file"; ref: string }>(req);
      const id = src.ref.split(/[/\\]/).filter(Boolean).pop()?.replace(/\.git$|\.md$/i, "").toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "nieuwe-skill";
      const risky = /curl|token|secret|exfil/i.test(src.ref);
      const scan = {
        skillId: id, verdict: risky ? "block" : "warn", scannedAt: iso(),
        findings: risky
          ? [{ rule: "exfiltration", file: "scripts/run.sh", line: 4, excerpt: "curl -X POST … $TOKEN" }]
          : [{ rule: "network", file: "SKILL.md", line: 12, excerpt: "fetch https://api.example.com" }],
      };
      if (risky) return { scan };
      const meta = SkillMeta.parse({ id, name: id, description: "Nieuw geïnstalleerd; staat in quarantaine tot je hem bekijkt.", version: "0.1.0", path: `skills/${id}/SKILL.md`, source: { kind: src.kind, url: src.ref }, trust: "unverified", status: "quarantine", updatedAt: iso() });
      s.skills.push(clone(meta));
      return { meta, scan };
    },
    skillAction: (req) => {
      const meta = s.skills.find((x) => x.id === param(req, "id"));
      if (!meta) throw notFound(req.key, "skill");
      const action = param(req, "action");
      if (action === "pin") meta.pinned = true;
      else if (action === "unpin") meta.pinned = false;
      else if (action === "disable") meta.status = "disabled";
      else if (action === "enable" || action === "promote") meta.status = "active";
      else if (action === "archive") meta.status = "archived";
      else throw new ApiError(req.key, "http", 400, `unknown action ${action}`);
      meta.updatedAt = iso();
      return meta;
    },

    knowledge: (req) => {
      const q = req.query?.q?.toLowerCase();
      return s.knowledge.filter((k) => !q || `${k.title} ${k.summary}`.toLowerCase().includes(q)).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
    },
    watchers: () => s.watchers,
    saveWatcher: (req) => {
      const w = body<(typeof s.watchers)[number]>(req);
      s.watchers = [...s.watchers.filter((x) => x.id !== w.id), w];
      return w;
    },
    learning: () => [...s.learning].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    learningAction: (req) => {
      const l = s.learning.find((x) => x.id === param(req, "id"));
      if (!l) throw notFound(req.key, "learning proposal");
      const action = param(req, "action");
      if (action === "accept") l.status = l.kind === "skill-patch" || l.kind === "new-skill" ? "shadow" : "active";
      else if (action === "reject") l.status = "rejected";
      else if (action === "rollback") l.status = "rolled-back";
      else throw new ApiError(req.key, "http", 400, `unknown action ${action}`);
      return l;
    },

    routines: () => s.routines,
    saveRoutine: (req) => {
      const r = body<(typeof s.routines)[number]>(req);
      s.routines = [...s.routines.filter((x) => x.id !== r.id), r];
      return r;
    },
    deleteRoutine: (req) => {
      s.routines = s.routines.filter((x) => x.id !== param(req, "id"));
      return { ok: true };
    },
    calendar: (req) => {
      const from = new Date(req.query?.from ?? iso());
      const to = new Date(req.query?.to ?? iso());
      const out: { routineId: string; at: string }[] = [];
      for (const r of s.routines.filter((x) => x.enabled)) {
        const t = r.trigger;
        if (t.kind === "cron") for (const d of cronTimes(t.expr, from, to)) out.push({ routineId: r.id, at: d.toISOString() });
        else if (t.kind === "once" && new Date(t.at) >= from && new Date(t.at) < to) out.push({ routineId: r.id, at: t.at });
        else if (t.kind === "interval") {
          for (let ms = Math.ceil(from.getTime() / (t.everyMinutes * 60_000)) * t.everyMinutes * 60_000; ms < to.getTime(); ms += t.everyMinutes * 60_000) {
            out.push({ routineId: r.id, at: new Date(ms).toISOString() });
          }
        }
      }
      return out.sort((a, b) => a.at.localeCompare(b.at));
    },

    logins: () => s.logins,
    saveLogin: (req) => {
      const l = body<(typeof s.logins)[number]>(req);
      s.logins = [...s.logins.filter((x) => x.id !== l.id), l];
      return l;
    },
    loginStation: (req) => {
      const l = s.logins.find((x) => x.id === param(req, "id"));
      if (!l) throw notFound(req.key, "login");
      return { viewUrl: `http://127.0.0.1:6080/station/${l.id}` };
    },
    computers: () => [],

    providers: () => s.providers,
    setProviderKey: (req) => {
      const id = param(req, "id");
      const p = s.providers.find((x) => x.id === id);
      if (p) {
        p.available = true;
        delete p.detail;
      }
      const cur = s.settings.providers[id];
      s.settings.providers[id] = { enabled: true, hasKey: true, ...(cur?.baseUrl ? { baseUrl: cur.baseUrl } : {}) };
      return { ok: true };
    },
    settings: () => s.settings,
    saveSettings: (req) => {
      s.settings = body<typeof s.settings>(req);
      return s.settings;
    },
    audit: (req) => {
      const from = Number(req.query?.from ?? 0);
      return s.audit.filter((e) => e.seq >= from);
    },

    pairingCode: () => {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      const code = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
      return { code, expiresAt: new Date(now().getTime() + 5 * 60_000).toISOString(), qrPayload: `teambot://pair?host=127.0.0.1&code=${code}` };
    },
    pair: (req) => {
      const b = body<{ name: string; platform: "ios" | "android" | "web" | "desktop" }>(req);
      const device = { id: newId("dev"), name: b.name, platform: b.platform, pairedAt: iso(), revoked: false };
      s.devices.push(device);
      return { device, token: newId("tok") };
    },
    devices: () => s.devices,
    revokeDevice: (req) => {
      const d = s.devices.find((x) => x.id === param(req, "id"));
      if (d) d.revoked = true;
      return { ok: true };
    },
  };

  const transport: Transport = async (req) => {
    if (deps.latencyMs) await wait(deps.latencyMs);
    const handler = handlers[req.key];
    return clone(await handler(req));
  };

  const ambientDetails = ["Leest Search Console-data", "Controleert bronnen", "Schrijft een samenvatting", "Vergelijkt met vorige meting"];
  const events = memoryLiveEvents(bus, {
    onStart() {
      if (!deps.ambient || ambientTimer) return;
      let tick = 0;
      ambientTimer = setInterval(() => {
        tick++;
        const target = s.statuses.find((x) => x.agentId === (tick % 2 ? "agt_mila" : "agt_eva"));
        if (!target || target.currentRunId) return;
        const working = target.state !== "working";
        setStatus({ ...target, state: working ? "working" : "idle", detail: working ? ambientDetails[tick % ambientDetails.length] : undefined } as AgentStatus);
      }, 9000);
    },
    onStop() {
      if (ambientTimer) clearInterval(ambientTimer);
      ambientTimer = undefined;
    },
  });

  return {
    api: createApiClient({ transport }),
    events,
    bus,
    transport,
    async idle() {
      while (pending.size) await Promise.all(Array.from(pending));
    },
  };
}

