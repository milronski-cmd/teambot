import {
  AgentDefinition,
  Approval,
  AuditEntry,
  ChannelStatus,
  DeviceView,
  Goal,
  Login,
  McpServerConfig,
  McpServerStatus,
  MemoryItem,
  Routine,
  Settings,
  SkillMeta,
  Task,
  Team,
  Watcher,
  newId,
  type AgentStatus,
  type ChangeLedgerStats,
  type ChangeRecord,
  type HostControl,
  type LearningProposal,
  type LocalEmbeddingStatus,
  type MemoryJournalEntry,
  type Message,
  type Presence,
  type Run,
  type SkillVersionState,
  type StopAllResult,
  type Thread,
} from "@teambot/contracts";
import { ApiError, createApiClient, type ApiClient, type ApiKey, type ApiRequest, type Transport } from "../api/client.ts";
import type { LiveEvents } from "../live/events.ts";
import { cronTimes } from "../lib/cron.ts";
import { goalProgress } from "../lib/kpi.ts";
import { MemoryBus, memoryLiveEvents } from "./bus.ts";
import { demoReply } from "./replies.ts";
import { seed, type AuditDraft } from "./seed.ts";

export interface MockBackendDeps {
  /** Clock for timestamps (tests pin it). */
  now?: () => Date;
  /** Simulated network latency per request in ms. Default 0. */
  latencyMs?: number;
  /** Delay between streamed reply chunks in ms. Default 0 (next macrotask). */
  streamDelayMs?: number;
  /** Small periodic status changes so the dashboard looks alive. Default false. */
  ambient?: boolean;
  /** Duration of each quarter of the simulated embedding model download in ms. Default 0 (next macrotask). */
  downloadStepMs?: number;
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

const fail = (key: ApiKey, status: number, code: string, message?: string) => new ApiError(key, "http", status, message ?? code, code);
const notFound = (key: ApiKey, what: string) => fail(key, 404, "not-found", `${what} not found`);
const clone = <T>(v: T): T => structuredClone(v);
const TERMINAL_TASK: readonly Task["status"][] = ["done", "failed", "cancelled"];
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Canonical JSON (sorted keys) as the audit log hashes it. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const GENESIS = "0".repeat(64);

/** hash = sha256(prevHash + canonical JSON of the rest), as AuditEntry documents it. */
async function entryHash(e: Omit<AuditEntry, "hash">): Promise<string> {
  const { prevHash, ...rest } = e;
  return sha256Hex(prevHash + canonical(rest));
}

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
  const streaming = new Map<string, { stopped: boolean; steer: string[] }>();
  const pairingCodes = new Map<string, { expiresAt: string; purpose: "device" | "channel-sender" }>();
  let halted = false;
  let ambientTimer: ReturnType<typeof setInterval> | undefined;
  let embedding: Pick<LocalEmbeddingStatus, "state" | "progress"> = { state: "missing" };
  const embeddingStatus = (): LocalEmbeddingStatus => ({
    model: "transformers:Xenova/multilingual-e5-small",
    inUse: true,
    allowDownload: s.settings.embeddings.allowModelDownload,
    ...embedding,
    source: "huggingface.co",
    sizeMb: 130,
  });
  /** The demo "downloads" in four steps; switching the setting off midway leaves the model missing. */
  const startEmbeddingDownload = () => {
    if (embedding.state === "downloading" || embedding.state === "present") return;
    embedding = { state: "downloading", progress: 0 };
    const p = (async () => {
      for (const progress of [0.25, 0.5, 0.75, 1]) {
        await wait(deps.downloadStepMs ?? 0);
        if (embedding.state !== "downloading") return;
        embedding = progress < 1 ? { state: "downloading", progress } : { state: "present" };
      }
    })().finally(() => pending.delete(p));
    pending.add(p);
  };

  let auditLog: AuditEntry[] | undefined;
  const auditChain = async (): Promise<AuditEntry[]> => {
    if (auditLog) return auditLog;
    const out: AuditEntry[] = [];
    for (const d of s.audit) out.push(await chain(out, d));
    auditLog = out;
    return out;
  };
  const chain = async (log: AuditEntry[], d: AuditDraft): Promise<AuditEntry> => {
    const prevHash = log.at(-1)?.hash ?? GENESIS;
    const { hash: _pending, ...base } = AuditEntry.parse({ ...d, seq: (log.at(-1)?.seq ?? 0) + 1, prevHash, hash: "pending" });
    return { ...base, hash: await entryHash(base) };
  };
  const audit = (actor: string, action: string, subject?: string, data: Record<string, unknown> = {}) => {
    const d: AuditDraft = { at: iso(), actor, action, data, ...(subject ? { subject } : {}) };
    s.audit.push(d);
    if (auditLog) {
      const log = auditLog;
      void chain(log, d).then((e) => log.push(e));
    }
  };

  const statusOf = (agentId: string): AgentStatus =>
    s.statuses.find((x) => x.agentId === agentId) ?? { agentId, state: "idle", spentTodayUsd: 0 };
  const setStatus = (next: AgentStatus) => {
    const i = s.statuses.findIndex((x) => x.agentId === next.agentId);
    if (i >= 0) s.statuses[i] = next;
    else s.statuses.push(next);
    bus.publish({ type: "agent.status", agentId: next.agentId, data: next });
  };
  const idleStatus = (agentId: string): AgentStatus => ({ agentId, state: "idle", spentTodayUsd: statusOf(agentId).spentTodayUsd });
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
  const putTask = (task: Task) => {
    task.updatedAt = iso();
    bus.publish({ type: "task.updated", agentId: task.ownerAgentId, taskId: task.id, data: task });
  };
  const putHost = (next: HostControl) => {
    s.host = next;
    bus.publish({ type: "host.control", data: next });
    return next;
  };
  const deviceView = (id: string) => s.devices.find((d) => d.id === id);
  const routineNext = (r: Routine): string | undefined => {
    if (!r.enabled) return undefined;
    const t = r.trigger;
    if (t.kind === "cron") return cronTimes(t.expr, now(), new Date(now().getTime() + 366 * 24 * 3600_000), 1)[0]?.toISOString();
    if (t.kind === "interval") return new Date(now().getTime() + t.everyMinutes * 60_000).toISOString();
    if (t.kind === "once") return Date.parse(t.at) > now().getTime() ? t.at : undefined;
    return undefined;
  };

  async function streamReply(run: Run, thread: Thread, text: string) {
    const control = { stopped: false, steer: [] as string[] };
    streaming.set(run.id, control);
    const messageId = newId("msg");
    const reply = demoReply(text, { costToday: moneyFmt.format(s.statuses.reduce((a, x) => a + x.spentTodayUsd, 0)) });
    const chunks = reply.text.match(/\S+\s*/g) ?? [reply.text];
    let sent = "";
    for (let i = 0; i < chunks.length; i += 3) {
      await wait(deps.streamDelayMs ?? 0);
      if (control.stopped) break;
      for (const steer of control.steer.splice(0)) {
        const note = `\n\n_Bijgestuurd: ${steer}_\n\n`;
        sent += note;
        bus.publish({ type: "run.text", agentId: run.agentId, runId: run.id, data: { delta: note, messageId } });
      }
      const delta = chunks.slice(i, i + 3).join("");
      sent += delta;
      bus.publish({ type: "run.text", agentId: run.agentId, runId: run.id, data: { delta, messageId } });
    }
    streaming.delete(run.id);
    const wasStopped = control.stopped;
    const msg: Message = {
      id: messageId, threadId: thread.id, role: "agent", agentId: run.agentId, runId: run.id,
      text: wasStopped ? `${sent}…` : sent, cards: [], at: iso(),
    };
    s.messages.push(msg);
    thread.updatedAt = msg.at;
    bus.publish({ type: "message.created", agentId: run.agentId, runId: run.id, data: msg });
    if (reply.result && !wasStopped) {
      const r = reply.result;
      const report: Message = { id: newId("msg"), threadId: thread.id, role: "agent", agentId: run.agentId, text: r.text, cards: [{ type: "task-result", data: { taskId: r.taskId, outcome: r.outcome } }], at: iso() };
      s.messages.push(report);
      bus.publish({ type: "message.created", agentId: run.agentId, data: report });
    }
    const usage = { inputTokens: 2400, outputTokens: Math.ceil(sent.length / 4), cachedInputTokens: 1800, costUsd: 0.004 };
    const done: Run = { ...run, status: wasStopped ? "stopped" : "succeeded", usage, output: msg.text.slice(0, 20_000), endedAt: iso() };
    const ri = s.runs.findIndex((r) => r.id === run.id);
    if (ri >= 0) s.runs[ri] = done;
    bus.publish({ type: "run.usage", agentId: run.agentId, runId: run.id, data: usage });
    bus.publish({ type: "run.finished", agentId: run.agentId, runId: run.id, data: done });
    const st = statusOf(run.agentId);
    setStatus({ agentId: run.agentId, state: "idle", spentTodayUsd: Math.round((st.spentTodayUsd + usage.costUsd) * 1000) / 1000 });
  }

  const changeStats = (records: ChangeRecord[]): ChangeLedgerStats => {
    const count = (f: (c: ChangeRecord) => boolean) => records.filter(f).length;
    const rejectedBy: ChangeLedgerStats["rejectedBy"] = {};
    const verdicts: ChangeLedgerStats["verdicts"] = {};
    for (const c of records) {
      if (c.status === "rejected" && c.rejectionCode) rejectedBy[c.rejectionCode] = (rejectedBy[c.rejectionCode] ?? 0) + 1;
      if (c.verdict) verdicts[c.verdict] = (verdicts[c.verdict] ?? 0) + 1;
    }
    const busy = (rejectedBy["not-needed"] ?? 0) + (rejectedBy.cooldown ?? 0) + (verdicts["no-effect"] ?? 0);
    return {
      proposed: records.length,
      rejected: count((c) => c.status === "rejected"),
      rejectedBy,
      applied: count((c) => c.appliedAt !== undefined),
      kept: count((c) => c.status === "kept"),
      reverted: count((c) => c.status === "reverted"),
      verdicts,
      busyRate: records.length ? busy / records.length : null,
    };
  };

  const undoEntry = (key: ApiKey, j: MemoryJournalEntry) => {
    if (j.undone) throw fail(key, 409, "already-undone");
    if (j.op === "forget") throw fail(key, 409, "cannot-undo", "Forgotten memory is deleted for real and cannot be restored.");
    s.memory = s.memory.filter((x) => x.id !== j.itemId);
    if (j.before) s.memory.push(j.before);
    j.undone = true;
    bus.publish({ type: "memory.written", data: { itemId: j.itemId, op: "undo", kind: (j.before ?? j.after)?.kind ?? "fact" } });
  };

  const channelStatus = (): ChannelStatus[] => {
    const out: ChannelStatus[] = [{ kind: "app", state: "running" }];
    const tg = s.settings.channels.telegram;
    if (tg) {
      if (!tg.enabled) out.push({ kind: "telegram", state: "stopped" });
      else if (!tg.loginId || !s.secretKeys[tg.loginId]?.includes("token")) out.push({ kind: "telegram", state: "error", error: "Geen bot-token ingesteld" });
      else out.push({ kind: "telegram", state: "running" });
    }
    const mail = s.settings.channels.email;
    if (mail) {
      const missing = !s.secretKeys[mail.smtp.loginId]?.includes("password");
      out.push(!mail.enabled ? { kind: "email", state: "stopped" } : missing ? { kind: "email", state: "error", error: "Geen SMTP-wachtwoord ingesteld" } : { kind: "email", state: "running" });
    }
    return out;
  };

  const networkStatus = () => {
    const enabled = s.settings.network.enabled;
    const addresses = [
      { address: "192.168.1.20", kind: "lan" as const, url: "http://192.168.1.20:4848", listening: true },
      { address: "100.101.102.103", kind: "tailscale" as const, url: "http://100.101.102.103:4848", listening: true },
    ];
    return { enabled, port: 4848, addresses: enabled ? addresses : [] };
  };

  const handlers: Record<ApiKey, Handler> = {
    health: () => ({ ok: true, version: "5.0.0-mock", uptimeSec: 3600 }),
    hello: () => ({ teambot: 5 as const, version: "5.0.0-mock" }),
    session: () => ({ token: "mock-session" }),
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

    stopAll: () => {
      halted = true;
      const result: StopAllResult = { ok: true, gateHalted: true, hostStopped: true, schedulerStopped: true, pausedTasks: [], stoppedRuns: [], releasedComputers: [], errors: [] };
      putHost({ state: "free", queue: [], stoppedUntil: new Date(now().getTime() + 30 * 60_000).toISOString() });
      for (const task of s.tasks.filter((t) => !TERMINAL_TASK.includes(t.status) && t.status !== "paused")) {
        task.status = "paused";
        putTask(task);
        result.pausedTasks.push(task.id);
      }
      for (const run of s.runs.filter((r) => r.status === "running" || r.status === "waiting-approval")) {
        const control = streaming.get(run.id);
        if (control) control.stopped = true;
        else {
          Object.assign(run, { status: "stopped", endedAt: iso() });
          bus.publish({ type: "run.finished", agentId: run.agentId, runId: run.id, data: run });
        }
        result.stoppedRuns.push(run.id);
      }
      for (const c of s.computers.filter((x) => x.state === "busy" || x.state === "ready")) {
        c.state = "stopped";
        bus.publish({ type: "computer.session", agentId: c.agentId, data: c });
        result.releasedComputers.push(c.id);
      }
      for (const st of s.statuses.filter((x) => x.state !== "idle")) setStatus({ ...idleStatus(st.agentId), state: "paused", detail: "Gestopt met de noodknop" });
      audit("user", "system.stop-all");
      return result;
    },
    resumeAll: () => {
      halted = false;
      for (const st of s.statuses.filter((x) => x.state === "paused")) setStatus(idleStatus(st.agentId));
      audit("user", "system.resume-all");
      return { ok: true };
    },
    shutdown: () => ({ ok: true }),
    network: () => networkStatus(),
    presence: (req) => {
      const p = body<Presence>(req);
      return { where: p.locked || p.idleSeconds > 300 ? "away" : "pc" };
    },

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
        reportsTo: c.id, teamId: c.teamId, model: { primary: "role:act", fallback: [] }, skills, autonomy: 1,
        access: { policy: { read: "always", internal: "always", write: "ask", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } },
        budget: { usdPerDay: 1 }, createdAt: iso(), updatedAt: iso(),
      });
    },
    saveAgent: (req) => {
      const a = AgentDefinition.parse({ ...body<AgentDefinition>(req), updatedAt: iso() });
      if (a.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      if (a.reportsTo === a.id) throw fail(req.key, 400, "invalid-reports-to", "an agent cannot report to itself");
      const i = s.agents.findIndex((x) => x.id === a.id);
      if (i >= 0) s.agents[i] = a;
      else {
        s.agents.push(a);
        s.statuses.push({ agentId: a.id, state: "idle", spentTodayUsd: 0 });
      }
      bus.publish({ type: "agent.updated", agentId: a.id, data: a });
      audit("user", "agent.save", a.id);
      return a;
    },
    deleteAgent: (req) => {
      const id = param(req, "id");
      const agent = s.agents.find((a) => a.id === id);
      if (!agent) throw notFound(req.key, "agent");
      if (agent.isChiefOfStaff) throw fail(req.key, 409, "chief-of-staff", "the chief of staff cannot be removed");
      s.agents = s.agents.filter((a) => a.id !== id).map((a) => (a.reportsTo === id ? { ...a, reportsTo: agent.reportsTo ?? chief().id } : a));
      s.statuses = s.statuses.filter((x) => x.agentId !== id);
      for (const l of s.logins) l.allowedAgentIds = l.allowedAgentIds.filter((x) => x !== id);
      bus.publish({ type: "agent.removed", agentId: id, data: { agentId: id } });
      audit("user", "agent.delete", id);
      return { ok: true };
    },
    listTeams: () => s.teams,
    saveTeam: (req) => {
      const t = Team.parse(body<Team>(req));
      if (t.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      s.teams = [...s.teams.filter((x) => x.id !== t.id), t];
      return t;
    },
    templates: () => s.templates,
    installTemplate: (req) => {
      const tpl = s.templates.find((x) => x.slug === param(req, "slug"));
      if (!tpl) throw notFound(req.key, "template");
      const overrides = body<{ overrides?: Partial<AgentDefinition> } | undefined>(req)?.overrides ?? {};
      const c = chief();
      let slug = tpl.slug;
      for (let n = 2; s.agents.some((a) => a.slug === slug); n++) slug = `${tpl.slug}-${n}`;
      const a = AgentDefinition.parse({
        id: newId("agt"), slug, name: tpl.name, role: tpl.name, description: tpl.description, reportsTo: c.id, teamId: c.teamId,
        model: { primary: "role:act", fallback: [] }, autonomy: 1, budget: { usdPerDay: 1 }, createdAt: iso(), updatedAt: iso(), ...overrides,
      });
      s.agents.push(a);
      s.statuses.push({ agentId: a.id, state: "idle", spentTodayUsd: 0 });
      bus.publish({ type: "agent.updated", agentId: a.id, data: a });
      return a;
    },

    chat: (req) => {
      const input = body<{ text: string; agentId?: string; threadId?: string }>(req);
      let thread = input.threadId ? s.threads.find((t) => t.id === input.threadId) : undefined;
      const agent = thread ? agentById(req.key, thread.agentId) : input.agentId ? agentById(req.key, input.agentId) : chief();
      if (!thread) {
        thread = { id: newId("thr"), agentId: agent.id, title: input.text.slice(0, 60), channel: "app", createdAt: iso(), updatedAt: iso() };
        s.threads.push(thread);
      }
      const userMsg: Message = { id: newId("msg"), threadId: thread.id, role: "user", text: input.text, cards: [], at: iso() };
      s.messages.push(userMsg);
      bus.publish({ type: "message.created", data: userMsg });
      const waiting = s.tasks.find((t) => t.threadId === thread.id && t.status === "waiting-user");
      if (waiting) answerWaitingTask(waiting);
      else s.questionIds = s.questionIds.filter((id) => s.messages.find((m) => m.id === id)?.threadId !== thread.id);
      const run: Run = {
        id: newId("run"), agentId: agent.id, threadId: thread.id, model: agent.model.primary, status: "running", skillsLoaded: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: iso(),
        ...(waiting ? { taskId: waiting.id } : {}),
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
    listRuns: (req) => {
      const q = req.query ?? {};
      const limit = q.limit ? Number(q.limit) : 100;
      return s.runs
        .filter((r) => (!q.agentId || r.agentId === q.agentId) && (!q.taskId || r.taskId === q.taskId) && (!q.status || r.status === q.status))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, limit);
    },
    steer: (req) => {
      const id = param(req, "id");
      if (!s.runs.some((r) => r.id === id)) throw notFound(req.key, "run");
      const control = streaming.get(id);
      if (!control) throw fail(req.key, 409, "run-not-running", "this run is no longer running");
      control.steer.push(body<{ text: string }>(req).text);
      return { ok: true };
    },
    stopRun: (req) => {
      const id = param(req, "id");
      const run = s.runs.find((r) => r.id === id);
      if (!run) throw notFound(req.key, "run");
      const control = streaming.get(id);
      if (control) control.stopped = true;
      else if (run.status === "running" || run.status === "waiting-approval") {
        Object.assign(run, { status: "stopped", endedAt: iso() });
        bus.publish({ type: "run.finished", agentId: run.agentId, runId: run.id, data: run });
      }
      return { ok: true };
    },
    getRun: (req) => {
      const run = s.runs.find((r) => r.id === param(req, "id"));
      if (!run) throw notFound(req.key, "run");
      return { run, events: [...(s.runEvents[run.id] ?? []), ...bus.forRun(run.id)] };
    },

    submitTask: (req) => {
      if (halted) throw fail(req.key, 409, "halted", "everything is stopped; resume first");
      const a = body<{ text: string; toAgentId?: string; goalId?: string; type?: string; priority?: Task["priority"]; doneWhen?: string[]; threadId?: string }>(req);
      const t = Task.parse({
        id: newId("tsk"), title: a.text.slice(0, 80), goal: a.text, type: a.type ?? "general", doneWhen: a.doneWhen ?? [],
        ownerAgentId: a.toAgentId ?? chief().id, createdBy: "user", goalId: a.goalId, threadId: a.threadId, priority: a.priority ?? "normal",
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
      return {
        task,
        runs: s.runs.filter((r) => r.taskId === task.id),
        subtasks: s.tasks.filter((t) => t.parentTaskId === task.id),
        steps: s.steps.filter((x) => x.taskId === task.id).sort((a, b) => a.at.localeCompare(b.at)),
      };
    },
    taskAction: (req) => {
      const task = s.tasks.find((t) => t.id === param(req, "id"));
      if (!task) throw notFound(req.key, "task");
      if (TERMINAL_TASK.includes(task.status)) throw fail(req.key, 409, "task-finished", "this task has already ended");
      const action = param(req, "action");
      if (action === "cancel") task.status = "cancelled";
      else if (action === "pause") task.status = "paused";
      else if (action === "resume") {
        if (halted) throw fail(req.key, 409, "halted", "everything is stopped; resume first");
        task.status = "queued";
      } else throw fail(req.key, 400, "unknown-action");
      putTask(task);
      return task;
    },
    answerTask: (req) => {
      const task = s.tasks.find((t) => t.id === param(req, "id"));
      if (!task) throw notFound(req.key, "task");
      if (task.status !== "waiting-user") throw fail(req.key, 409, "not-waiting", "this task is not waiting for an answer");
      const text = body<{ text: string }>(req).text;
      if (task.threadId) {
        const m: Message = { id: newId("msg"), threadId: task.threadId, role: "user", text, cards: [], at: iso() };
        s.messages.push(m);
        bus.publish({ type: "message.created", taskId: task.id, data: m });
      }
      answerWaitingTask(task);
      return task;
    },

    listGoals: () => s.goals,
    saveGoal: (req) => {
      const g = Goal.parse({ ...body<Goal>(req), updatedAt: iso() });
      if (g.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      s.goals = [...s.goals.filter((x) => x.id !== g.id), g];
      bus.publish({ type: "goal.updated", data: g });
      return g;
    },
    deleteGoal: (req) => {
      const id = param(req, "id");
      if (!s.goals.some((g) => g.id === id)) throw notFound(req.key, "goal");
      s.goals = s.goals.filter((g) => g.id !== id);
      s.readings = s.readings.filter((r) => r.goalId !== id);
      return { ok: true };
    },
    goalReadings: (req) => s.readings.filter((r) => r.goalId === param(req, "id")),

    approvals: (req) => {
      const q = (req.query ?? {}) as { status?: string; since?: string; limit?: number | string };
      if (q.status !== "decided") return s.approvals.filter((a) => a.status === "pending").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const at = (a: Approval) => a.decidedAt ?? a.createdAt;
      return s.approvals
        .filter((a) => a.status !== "pending" && at(a) >= (q.since ?? ""))
        .sort((a, b) => at(b).localeCompare(at(a)))
        .slice(0, Number(q.limit ?? 20));
    },
    decide: (req) => {
      const a = s.approvals.find((x) => x.id === param(req, "id"));
      if (!a) throw notFound(req.key, "approval");
      if (a.status !== "pending") throw fail(req.key, 409, "already-decided");
      const d = body<{ approve: boolean; scope: Approval["scope"] }>(req);
      const next = Approval.parse({ ...a, status: d.approve ? "approved" : "denied", scope: d.scope, decidedVia: "dashboard", decidedAt: iso() });
      s.approvals[s.approvals.indexOf(a)] = next;
      bus.publish({ type: "approval.resolved", agentId: next.agentId, taskId: next.taskId, data: next });
      const decisionId = next.kind === "decision" && typeof next.payload.decisionId === "string" ? next.payload.decisionId : undefined;
      const decision = decisionId ? s.decisions.find((x) => x.id === decisionId) : undefined;
      if (decision) {
        decision.status = d.approve ? "approved" : "rejected";
        decision.decidedBy = "user";
        bus.publish({ type: "decision.decided", agentId: next.agentId, data: decision });
      }
      const st = statusOf(next.agentId);
      if (st.state === "waiting-approval") setStatus(d.approve ? { ...st, state: "working", detail: "Gaat verder na je akkoord" } : idleStatus(next.agentId));
      audit("user", d.approve ? "approval.approved" : "approval.denied", next.id);
      return next;
    },
    decisions: (req) =>
      s.decisions
        .filter((decision) => !req.query?.status || decision.status === req.query.status)
        .map((decision) => {
          const proposal = s.proposals.find((p) => p.id === decision.proposalId)!;
          const critique = s.critiques.find((c) => c.proposalId === proposal.id)!;
          return { decision, proposal, critique };
        }),
    changes: (req) => s.changes.filter((c) => !req.query?.resource || c.resource === req.query.resource),
    changeStats: (req) => {
      const q = req.query ?? {};
      return changeStats(s.changes.filter((c) => (!q.agentId || c.agentId === q.agentId) && (!q.since || c.createdAt >= q.since)));
    },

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
    memoryHistory: (req) => {
      const id = param(req, "id");
      return s.journal.filter((j) => j.itemId === id).sort((a, b) => a.at.localeCompare(b.at));
    },
    memorySave: (req) => {
      const input = body<MemoryItem>(req);
      if (input.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      const i = s.memory.findIndex((x) => x.id === input.id);
      const before = i >= 0 ? s.memory[i] : undefined;
      const next = MemoryItem.parse({ ...input, createdAt: before?.createdAt ?? iso(), updatedAt: iso() });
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
      // Like the engine: forgetting is a real delete, so the journal keeps no copy of the text.
      s.journal = s.journal.map((j) => (j.itemId === m.id ? { id: j.id, op: j.op, itemId: j.itemId, actor: j.actor, at: j.at, undone: j.undone, ...(j.batchId ? { batchId: j.batchId } : {}) } : j));
      s.journal.unshift({ id: newId("jrn"), op: "forget", itemId: m.id, actor: "user", at: iso(), undone: false });
      bus.publish({ type: "memory.written", data: { itemId: m.id, op: "forget", kind: m.kind } });
      return { ok: true };
    },
    memoryJournal: () => [...s.journal].sort((a, b) => b.at.localeCompare(a.at)),
    memoryUndo: (req) => {
      const j = s.journal.find((x) => x.id === param(req, "id"));
      if (!j) throw notFound(req.key, "journal entry");
      undoEntry(req.key, j);
      return { ok: true };
    },
    memoryUndoBatch: (req) => {
      const batch = s.journal.filter((j) => j.batchId === param(req, "id")).sort((a, b) => b.at.localeCompare(a.at));
      if (!batch.length) throw notFound(req.key, "batch");
      let undone = 0;
      const failed: { id: string; error: string }[] = [];
      for (const j of batch) {
        if (j.undone) {
          failed.push({ id: j.id, error: "already undone" });
          continue;
        }
        undoEntry(req.key, j);
        undone++;
      }
      return { undone, failed };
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
          ? [{ rule: "exfiltration", severity: "critical", ruleId: "curl_post_secret", description: "Stuurt een geheim naar een externe server", file: "scripts/run.sh", line: 4, excerpt: "curl -X POST … $TOKEN" }]
          : [{ rule: "network", severity: "low", ruleId: "fetch_url", description: "Haalt data op van internet", file: "SKILL.md", line: 12, excerpt: "fetch https://api.example.com" }],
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
      let version: SkillVersionState | undefined;
      if (action === "pin") meta.pinned = true;
      else if (action === "unpin") meta.pinned = false;
      else if (action === "disable") meta.status = "disabled";
      else if (action === "enable") meta.status = "active";
      else if (action === "archive") meta.status = "archived";
      else if (action === "promote") {
        if (meta.status !== "shadow" && !meta.version.endsWith("-shadow")) throw fail(req.key, 409, "no-shadow-version", "there is no shadow version to promote");
        meta.status = "active";
        meta.version = meta.version.replace(/-shadow$/, "");
        version = "promoted";
      } else if (action === "rollback") {
        const [maj = "1", min = "0"] = meta.version.split(".");
        const prev = Number(min) > 0 ? `${maj}.${Number(min) - 1}.0` : undefined;
        if (!prev) throw fail(req.key, 409, "no-previous-version", "there is no previous version");
        meta.version = prev;
        version = "rolled-back";
      } else throw fail(req.key, 400, "unknown-action");
      meta.updatedAt = iso();
      if (version) bus.publish({ type: "skill.version", data: { skillId: meta.id, version: meta.version, state: version } });
      return meta;
    },

    knowledge: (req) => {
      const q = req.query?.q?.toLowerCase();
      return s.knowledge.filter((k) => !q || `${k.title} ${k.summary}`.toLowerCase().includes(q)).sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
    },
    watchers: () => s.watchers,
    saveWatcher: (req) => {
      const w = Watcher.parse(body<Watcher>(req));
      if (w.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      s.watchers = [...s.watchers.filter((x) => x.id !== w.id), w];
      return w;
    },
    deleteWatcher: (req) => {
      const id = param(req, "id");
      if (!s.watchers.some((w) => w.id === id)) throw notFound(req.key, "watcher");
      s.watchers = s.watchers.filter((w) => w.id !== id);
      return { ok: true };
    },
    forwardLink: (req) => {
      const { url, agentId } = body<{ url: string; agentId?: string }>(req);
      let host = "";
      try {
        host = new URL(url).hostname;
      } catch {
        throw fail(req.key, 400, "invalid-url");
      }
      const known = s.knowledge.find((k) => k.url === url);
      if (known) return { verdict: "not-useful", reasoning: `Dit is al bekend: "${known.title}" staat sinds ${known.fetchedAt.slice(0, 10)} in de kennisbank.`, proposals: [] };
      if (host === "github.com") {
        const proposal: LearningProposal = {
          id: newId("lrn"), agentId: agentId ?? chief().id, source: "forwarded", kind: "new-skill", title: `Skill bekijken uit ${url.replace(/^https?:\/\//, "")}`,
          diff: `+ bron: ${url}`, rationale: "Een repository met een werkwijze die we nog niet hebben; eerst in quarantaine testen.", testResult: "not-run", status: "proposed", createdAt: iso(),
        };
        s.learning.push(proposal);
        return { verdict: "useful", reasoning: "Bevat een werkwijze die nog niet in onze skills staat. Voorstel: als nieuwe skill testen.", proposals: [proposal] };
      }
      return { verdict: "unsure", reasoning: "Niet genoeg informatie om te zeggen of dit iets toevoegt. Geen voorstel gemaakt.", proposals: [] };
    },
    learning: () => [...s.learning].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    learningAction: (req) => {
      const l = s.learning.find((x) => x.id === param(req, "id"));
      if (!l) throw notFound(req.key, "learning proposal");
      const action = param(req, "action");
      if (action === "approve") {
        if (l.status !== "proposed") throw fail(req.key, 409, "not-proposed");
        l.status = l.kind === "skill-patch" ? "shadow" : "active";
        if (l.kind === "skill-patch" && l.target) bus.publish({ type: "skill.version", data: { skillId: l.target, version: "shadow", state: "shadow" } });
      } else if (action === "reject") {
        if (l.status !== "proposed" && l.status !== "shadow") throw fail(req.key, 409, "not-open");
        l.status = "rejected";
      } else if (action === "rollback") {
        if (l.status !== "active" && l.status !== "shadow") throw fail(req.key, 409, "not-active");
        l.status = "rolled-back";
      } else throw fail(req.key, 400, "unknown-action");
      return l;
    },

    routines: () => s.routines,
    saveRoutine: (req) => {
      const input = Routine.parse(body<Routine>(req));
      if (input.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      if (!input.agentId && !input.job) throw fail(req.key, 400, "agent-required", "a routine needs an agent");
      const nextRunAt = routineNext(input);
      const { nextRunAt: _drop, ...rest } = input;
      const r: Routine = nextRunAt ? { ...rest, nextRunAt } : rest;
      s.routines = [...s.routines.filter((x) => x.id !== r.id), r];
      return r;
    },
    deleteRoutine: (req) => {
      const id = param(req, "id");
      if (!s.routines.some((r) => r.id === id)) throw notFound(req.key, "routine");
      s.routines = s.routines.filter((x) => x.id !== id);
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
    jobs: (req) => {
      const q = req.query ?? {};
      return s.jobs
        .filter((j) => (!q.routineId || j.routineId === q.routineId) && (!q.agentId || j.agentId === q.agentId) && (!q.status || j.status === q.status))
        .sort((a, b) => b.runAt.localeCompare(a.runAt))
        .slice(0, q.limit ? Number(q.limit) : 100);
    },
    hook: (req) => {
      const path = param(req, "path");
      const matched = s.routines.filter((r) => r.enabled && r.trigger.kind === "webhook" && r.trigger.path === path);
      const jobIds = matched.map((r) => {
        const job = { id: newId("job"), queue: "routines", kind: "routine.run", payload: { routineId: r.id }, status: "queued" as const, attempts: 0, maxAttempts: 3, runAt: iso(), routineId: r.id, ...(r.agentId ? { agentId: r.agentId } : {}), createdAt: iso(), updatedAt: iso() };
        s.jobs.push(job);
        bus.publish({ type: "routine.fired", data: { routineId: r.id, jobId: job.id } });
        return job.id;
      });
      return { matched: matched.length, jobIds };
    },

    logins: () => s.logins,
    saveLogin: (req) => {
      const l = Login.parse(body<Login>(req));
      if (l.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      s.logins = [...s.logins.filter((x) => x.id !== l.id), l];
      audit("user", "login.save", l.id);
      return l;
    },
    setLoginSecret: (req) => {
      const id = param(req, "id");
      if (!s.logins.some((l) => l.id === id)) throw notFound(req.key, "login");
      s.secretKeys[id] = Object.keys(body<{ secret: Record<string, string> }>(req).secret);
      audit("user", "login.secret", id, { fields: s.secretKeys[id] });
      return { ok: true };
    },
    loginStation: (req) => {
      const l = s.logins.find((x) => x.id === param(req, "id"));
      if (!l) throw notFound(req.key, "login");
      if (l.kind !== "browser-session") throw fail(req.key, 409, "not-browser-session", "this login is connected through OAuth or an API key, not a browser session");
      if (!l.sites.length) throw fail(req.key, 409, "no-sites", "add the site(s) the session belongs to first");
      const viewUrl = `/api/v1/logins/${encodeURIComponent(l.id)}/station/live`;
      bus.publish({ type: "login.station", data: { loginId: l.id, state: "open", viewUrl } });
      return { viewUrl };
    },
    finishLoginStation: (req) => {
      const l = s.logins.find((x) => x.id === param(req, "id"));
      if (!l) throw notFound(req.key, "login");
      l.status = "ok";
      l.lastCheckedAt = iso();
      bus.publish({ type: "login.station", data: { loginId: l.id, state: "saved", status: "ok" } });
      bus.publish({ type: "login.status", data: { loginId: l.id, status: "ok" } });
      return { saved: true, status: l.status };
    },
    cancelLoginStation: (req) => {
      const id = param(req, "id");
      if (!s.logins.some((l) => l.id === id)) throw notFound(req.key, "login");
      bus.publish({ type: "login.station", data: { loginId: id, state: "cancelled" } });
      return { ok: true };
    },
    computers: () => s.computers,
    host: () => s.host,
    hostAllow: () => {
      const { stoppedUntil: _lifted, ...rest } = s.host;
      return putHost(rest.agentId ? { ...rest, state: "in-use" } : rest);
    },
    hostStop: () => {
      audit("user", "host.stop");
      return putHost({ state: "free", queue: [], stoppedUntil: new Date(now().getTime() + 30 * 60_000).toISOString() });
    },

    providers: () => s.providers,
    setProviderKey: (req) => {
      const id = param(req, "id");
      const p = s.providers.find((x) => x.id === id);
      if (p) {
        p.available = true;
        p.state = "ok";
        delete p.detail;
      }
      const cur = s.settings.providers[id];
      s.settings.providers[id] = { ...(cur ?? { enabled: true }), enabled: true, hasKey: true };
      audit("user", "provider.key", id);
      return { ok: true };
    },
    settings: () => s.settings,
    saveSettings: (req) => {
      const next = Settings.parse(body<Settings>(req));
      for (const [id, p] of Object.entries(next.providers)) {
        p.hasKey = s.settings.providers[id]?.hasKey ?? false;
        if (p.compatible === "openai" && !s.providers.some((x) => x.id === id)) {
          s.providers.push({ id, kind: "api", label: p.label ?? id, available: p.enabled && (p.needsKey === false || p.hasKey), state: p.enabled ? (p.needsKey === false || p.hasKey ? "ok" : "no-key") : "disabled", usageWindows: [] });
        }
      }
      s.providers = s.providers.filter((x) => x.kind !== "api" || !s.settings.providers[x.id]?.compatible || next.providers[x.id]);
      next.push.apns.hasKey = s.settings.push.apns.hasKey;
      const download = next.embeddings.allowModelDownload;
      if (download !== s.settings.embeddings.allowModelDownload) {
        if (download) startEmbeddingDownload();
        else if (embedding.state === "downloading") embedding = { state: "missing" };
      }
      s.settings = next;
      return s.settings;
    },
    embeddingModel: () => embeddingStatus(),
    downloadEmbeddingModel: (req) => {
      if (!s.settings.embeddings.allowModelDownload) throw fail(req.key, 409, "download-off", "downloading the local embedding model is off in Settings");
      if (embedding.state === "failed") embedding = { state: "missing" };
      startEmbeddingDownload();
      return embeddingStatus();
    },
    mcpServers: () => s.mcp,
    saveMcpServer: (req) => {
      const config = McpServerConfig.parse(body<McpServerConfig>(req));
      if (config.id !== param(req, "id")) throw fail(req.key, 400, "id-mismatch");
      if (config.id === "teambot") throw fail(req.key, 400, "reserved-id", '"teambot" is reserved for TeamBot\'s own server');
      const needsAuth = config.transport.kind === "http" && config.oauth !== false && /oauth|auth/.test(config.transport.url);
      const status = McpServerStatus.parse({
        id: config.id, label: config.label, deferred: config.deferTools ?? false,
        ...(config.enabled ? (needsAuth ? { state: "needs-auth", toolCount: 0, authorizationUrl: `https://auth.example.com/authorize?server=${config.id}` } : { state: "connected", toolCount: 6, connectedAt: iso() }) : { state: "disabled", toolCount: 0 }),
      });
      s.mcp = [...s.mcp.filter((x) => x.config.id !== config.id), { config, status }];
      bus.publish({ type: "mcp.status", data: status });
      return status;
    },
    deleteMcpServer: (req) => {
      const id = param(req, "id");
      if (!s.mcp.some((x) => x.config.id === id)) throw notFound(req.key, "mcp server");
      s.mcp = s.mcp.filter((x) => x.config.id !== id);
      return { ok: true };
    },
    mcpSignIn: (req) => {
      const entry = s.mcp.find((x) => x.config.id === param(req, "id"));
      if (!entry) throw notFound(req.key, "mcp server");
      if (entry.status.state !== "needs-auth") return {};
      const url = entry.status.authorizationUrl ?? `https://auth.example.com/authorize?server=${entry.config.id}`;
      setTimeout(() => {
        entry.status = McpServerStatus.parse({ ...entry.status, state: "connected", toolCount: 9, connectedAt: iso(), authorizationUrl: undefined });
        bus.publish({ type: "mcp.status", data: entry.status });
      }, deps.streamDelayMs ?? 0);
      return { authorizationUrl: url };
    },
    audit: async (req) => {
      const from = Number(req.query?.from ?? 0);
      return (await auditChain()).filter((e) => e.seq >= from);
    },
    auditVerify: async () => {
      const log = await auditChain();
      let prev = GENESIS;
      for (const e of log) {
        const { hash, ...rest } = e;
        if (e.prevHash !== prev || (await entryHash(rest)) !== hash) return { ok: false, brokenAt: e.seq };
        prev = hash;
      }
      return { ok: true };
    },
    evalsLatest: () => s.evals,
    licenses: () => ({
      teambot: "Apache License\nVersion 2.0, January 2004\n\nTeamBot\nCopyright 2026 TeamBot contributors",
      thirdParty: "TeamBot 5.0.0 - third-party licences (demo)\n\nreact@19.3.1  MIT  [dashboard]\nzod@4.6.7  MIT  [app, dashboard]",
    }),

    pairingCode: (req) => {
      const opts = body<{ purpose: "device" | "channel-sender" } | undefined>(req);
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      const code = Array.from(bytes, (b) => PAIRING_ALPHABET[b % PAIRING_ALPHABET.length]).join("");
      const expiresAt = new Date(now().getTime() + 5 * 60_000).toISOString();
      pairingCodes.set(code, { expiresAt, purpose: opts?.purpose ?? "device" });
      const hosts = networkStatus().addresses.filter((a) => a.listening).map((a) => a.url);
      return { code, expiresAt, qrPayload: `teambot://pair?code=${code}${hosts.map((h) => `&host=${encodeURIComponent(h)}`).join("")}`, hosts };
    },
    pair: (req) => {
      const b = body<{ code: string; name: string; platform: DeviceView["platform"]; pushToken?: string }>(req);
      const entry = pairingCodes.get(b.code);
      if (!entry || entry.purpose !== "device" || entry.expiresAt < iso()) throw fail(req.key, 401, "invalid-code", "unknown or expired pairing code");
      pairingCodes.delete(b.code);
      const device = DeviceView.parse({ id: newId("dev"), name: b.name, platform: b.platform, pairedAt: iso(), hasPush: !!b.pushToken });
      s.devices.push(device);
      bus.publish({ type: "pairing.changed", data: { purpose: "device", id: device.id, label: device.name, state: "paired" } });
      return { device, token: newId("tok") };
    },
    devices: () => s.devices,
    revokeDevice: (req) => {
      const d = deviceView(param(req, "id"));
      if (!d) throw notFound(req.key, "device");
      d.revoked = true;
      bus.publish({ type: "pairing.changed", data: { purpose: "device", id: d.id, label: d.name, state: "revoked" } });
      return { ok: true };
    },
    setPushToken: (req) => {
      const d = deviceView(param(req, "id"));
      if (!d) throw notFound(req.key, "device");
      d.hasPush = !!body<{ pushToken?: string }>(req).pushToken;
      return d;
    },
    dashboardSession: () => ({ ok: true }),
    setApnsKey: (req) => {
      const key = body<{ key: string }>(req).key.trim();
      if (!key.startsWith("-----BEGIN PRIVATE KEY-----") || !key.endsWith("-----END PRIVATE KEY-----")) throw fail(req.key, 400, "invalid-apns-key", "this is not an APNs auth key");
      s.settings.push.apns.hasKey = true;
      return { ok: true };
    },
    pushTest: (req) => {
      const a = s.settings.push.apns;
      const missing = [...(["keyId", "teamId", "bundleId"] as const).filter((k) => !a[k]), ...(a.hasKey ? [] : ["key"])];
      if (missing.length) throw fail(req.key, 409, "push-not-configured", `APNs is not set up yet: ${missing.join(", ")} missing`);
      return { results: s.devices.filter((d) => d.hasPush && !d.revoked).map((d) => ({ deviceId: d.id, name: d.name, ok: true })) };
    },
    pushKey: () => ({}),
    channels: () => channelStatus(),
    channelSenders: () => s.senders,
    revokeSender: (req) => {
      const sender = s.senders.find((x) => x.channel === param(req, "channel") && x.senderId === param(req, "senderId"));
      if (!sender) throw notFound(req.key, "sender");
      sender.revoked = true;
      bus.publish({ type: "pairing.changed", data: { purpose: "channel-sender", id: `${sender.channel}:${sender.senderId}`, ...(sender.displayName ? { label: sender.displayName } : {}), state: "revoked" } });
      return { ok: true };
    },
  };

  function answerWaitingTask(task: Task) {
    task.status = "running";
    putTask(task);
    s.questionIds = s.questionIds.filter((id) => s.messages.find((m) => m.id === id)?.threadId !== task.threadId);
    setStatus({ ...statusOf(task.ownerAgentId), state: "working", detail: "Gaat verder met je antwoord" });
  }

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
        if (halted) return;
        const target = s.statuses.find((x) => x.agentId === (tick % 2 ? "agt_mila" : "agt_eva"));
        if (!target || target.currentRunId) return;
        const working = target.state !== "working";
        setStatus(working ? { ...target, state: "working", detail: ambientDetails[tick % ambientDetails.length]! } : idleStatus(target.agentId));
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
