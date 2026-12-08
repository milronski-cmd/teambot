import {
  Assignment,
  AgentStatus,
  newId,
  nowIso,
  Task,
  type AgentDefinition,
  type AgentRegistry,
  type AgentRuntime,
  type BudgetService,
  type ChannelKind,
  type EventBus,
  type Evidence,
  type Job,
  type JobHandler,
  type MemoryService,
  type ModelGateway,
  type ModelRole,
  type Notifier,
  type Orchestrator,
  type Run,
  type Scheduler,
  type TaskOutcome,
  type ThreadStore,
  type ToolDescriptor,
  type ToolHandler,
  type Usage,
} from "@teambot/contracts";
import { z } from "zod";
import type { Db } from "@teambot/store";
import { createGoalService, GOAL_MARKER, type GoalReview, type GoalServiceImpl } from "./goals.ts";
import { t, type Locale } from "./i18n.ts";
import { hashOf, parseStructured, proseOf } from "./output.ts";
import { createPrompts, type Prompts } from "./prompts.ts";
import { jsonSchemaOf, Understanding, Verification, WorkOutput, type EvidenceDraft, type SubtaskSpec } from "./schemas.ts";
import { createTaskStore, isTerminal, LADDER, type StepRecord, type TaskState } from "./task-store.ts";
import { createThreadStore } from "./threads.ts";

export const TASK_QUEUE = "tasks";
export const TASK_JOB = "task.run";

export interface OrchestratorLimits {
  /** Agent turns per task before it fails, whatever the ladder says. */
  maxTurns: number;
  maxSubtasks: number;
  /** Parent chain length; deeper tasks may not delegate. */
  maxDepth: number;
  /** Delegation rounds per task (the second one is for work that came back). */
  maxDelegationRounds: number;
  /** Thread messages passed as context to a chat turn (0 when the runtime keeps history itself). */
  chatHistory: number;
  /** A running task without a heartbeat for this long is re-enqueued by sweep(). */
  staleMs: number;
  heartbeatMs: number;
  verifyRole: ModelRole;
  classifyRole: ModelRole;
}

const DEFAULT_LIMITS: OrchestratorLimits = {
  maxTurns: 8,
  maxSubtasks: 8,
  maxDepth: 3,
  maxDelegationRounds: 2,
  chatHistory: 20,
  staleMs: 30 * 60_000,
  heartbeatMs: 20_000,
  verifyRole: "cheap",
  classifyRole: "cheap",
};

export interface OrchestratorDeps {
  db: Db;
  events: EventBus;
  registry: AgentRegistry;
  runtime: AgentRuntime;
  scheduler: Scheduler;
  /** Cheap classification, output extraction and verification. Without it, code-only fallbacks are used. */
  models?: ModelGateway;
  threads?: ThreadStore;
  goals?: GoalServiceImpl;
  memory?: Pick<MemoryService, "contextFor">;
  notifier?: Notifier;
  budget?: Pick<BudgetService, "allow">;
  promptsDir?: string;
  locale?: Locale;
  limits?: Partial<OrchestratorLimits>;
}

/** CONTRACT-PROPOSAL: Run.output (final assistant text) so callers need not rebuild it from run.text events. */
type RunWithOutput = Run & { output?: string };

/** CONTRACT-PROPOSAL: Orchestrator.submit(assignment, from, opts?) with Assignment.threadId for results that report back in a chat. */
export interface SubmitOptions {
  threadId?: string;
  parentTaskId?: string;
  /** Skip the cheap classification (used for subtasks the chief already specified). */
  understanding?: Understanding;
}

export type ClaimResult = { ok: true } | { ok: false; resource: string; heldByTaskId: string; heldByAgentId: string };

/** CONTRACT-PROPOSAL: start/recover, answer, claim, steps and tools() on the Orchestrator interface (the API needs answer and steps). */
export interface OrchestratorImpl extends Orchestrator {
  goals: GoalServiceImpl;
  submit(assignment: Assignment, from: "user" | string, opts?: SubmitOptions): Promise<Task>;
  /**
   * Re-enqueues unfinished tasks and starts the watchdog. Call once on startup, before Scheduler.start(): a job from
   * before the restart that runs first would start a turn that the re-enqueued job then runs a second time.
   */
  start(opts?: { watchdogMs?: number }): { recovered: number };
  stop(): void;
  recover(): number;
  /** Watchdog: wakes tasks whose wait is already satisfied and re-enqueues stalled ones. */
  sweep(): number;
  /** The user's answer to a task in "waiting-user"; throws for any other status so an answer is never dropped silently. */
  answer(taskId: string, text: string): Promise<Task>;
  claim(taskId: string, resources: string[]): ClaimResult;
  subtasks(taskId: string): Task[];
  steps(taskId: string): StepRecord[];
  state(taskId: string): TaskState;
  /** Tools for agents (register them in the ToolGate): task_create, task_status, resource_claim. */
  tools(): { descriptor: ToolDescriptor; handler: ToolHandler }[];
}

class StaleJob extends Error {}

type Step = { kind: "continue" } | { kind: "wait"; key: string } | { kind: "exit" };
const CONTINUE: Step = { kind: "continue" };
const EXIT: Step = { kind: "exit" };
const wait = (key: string): Step => ({ kind: "wait", key });

const childrenKey = (taskId: string) => `task:${taskId}:children`;
const userKey = (taskId: string) => `task:${taskId}:user`;
const claimKey = (resource: string) => `claim:${resource}`;
const runKey = (runId: string) => `run:${runId}`;

const MAX_RUN_TEXTS = 500;

const TASK_OUTCOMES: ReadonlySet<string> = new Set(["succeeded", "nothing-needed", "partially", "failed", "needs-decision"]);

const addUsage = (a: Usage, b: Partial<Usage> | undefined): Usage => ({
  inputTokens: a.inputTokens + (b?.inputTokens ?? 0),
  outputTokens: a.outputTokens + (b?.outputTokens ?? 0),
  cachedInputTokens: a.cachedInputTokens + (b?.cachedInputTokens ?? 0),
  costUsd: a.costUsd + (b?.costUsd ?? 0),
});

const toEvidence = (e: EvidenceDraft, agentId: string): Evidence => ({
  claim: e.claim,
  ...(e.value !== undefined ? { value: e.value } : {}),
  source: { kind: e.sourceKind, ref: e.ref ?? agentId, ...(e.url ? { url: e.url } : {}), at: nowIso() },
  trust: e.trust,
});

const firstLine = (text: string, max = 80) => {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

const significantWords = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4);

export function createOrchestrator(deps: OrchestratorDeps): OrchestratorImpl {
  const limits: OrchestratorLimits = { ...DEFAULT_LIMITS, ...deps.limits };
  const locale: Locale = deps.locale ?? "nl";
  const store = createTaskStore(deps.db);
  const threads = deps.threads ?? createThreadStore({ db: deps.db, events: deps.events });
  const goals = deps.goals ?? createGoalService({ db: deps.db, scheduler: deps.scheduler, registry: deps.registry, ...(deps.promptsDir ? { promptsDir: deps.promptsDir } : {}), locale });
  let prompts: Prompts | undefined;
  const p = () => (prompts ??= createPrompts(deps.promptsDir));
  const { registry, events, scheduler } = deps;

  // ── run output collection ────────────────────────────────────────────────────────────
  const runText = new Map<string, { chunks: string[]; at: number }>();
  events.subscribe(
    (e) => {
      if (e.type !== "run.text" || !e.runId) return;
      let entry = runText.get(e.runId);
      if (!entry) {
        entry = { chunks: [], at: Date.now() };
        runText.set(e.runId, entry);
        if (runText.size > MAX_RUN_TEXTS) {
          const cutoff = Date.now() - 3_600_000;
          for (const [id, v] of runText) if (v.at < cutoff || runText.size > MAX_RUN_TEXTS) runText.delete(id);
        }
      }
      entry.chunks.push(e.data.delta);
    },
    (e) => e.type === "run.text",
  );
  const takeOutput = (run: RunWithOutput): string => {
    const collected = runText.get(run.id)?.chunks.join("") ?? "";
    runText.delete(run.id);
    return typeof run.output === "string" && run.output.length > 0 ? run.output : collected;
  };

  /** Thread of each chat turn in progress, so tasks it creates report back in that thread. */
  const runThread = new Map<string, string>();
  // The current run id lets cancel/pause stop a turn that is still going.
  events.subscribe(
    (e) => {
      if (e.type === "run.finished") {
        runThread.delete(e.data.id);
        return;
      }
      if (e.type !== "run.started") return;
      if (!e.data.taskId) {
        if (e.data.threadId) runThread.set(e.data.id, e.data.threadId);
        return;
      }
      const task = store.get(e.data.taskId);
      if (!task || isTerminal(task)) return;
      store.saveState({ ...store.state(e.data.taskId), currentRunId: e.data.id });
    },
    (e) => e.type === "run.started" || e.type === "run.finished",
  );

  // Runs that returned before finishing (waiting for approval) resume the task when they end.
  events.subscribe(
    (e) => {
      if (e.type !== "run.finished" || !e.data.taskId) return;
      const st = store.state(e.data.taskId);
      if (st.currentRunId !== e.data.id || st.waitingOn !== runKey(e.data.id)) return;
      store.saveState({ ...st, awaitedRun: { ...e.data, output: takeOutput(e.data) } });
      wake(e.data.taskId, runKey(e.data.id));
    },
    (e) => e.type === "run.finished",
  );

  // ── helpers ──────────────────────────────────────────────────────────────────────────
  const publishTask = (task: Task, type: "task.created" | "task.updated" = "task.updated") =>
    events.publish({ type, taskId: task.id, agentId: task.ownerAgentId, data: task });

  const setAgentStatus = (agentId: string, state: AgentStatus["state"], extra: { taskId?: string; runId?: string; detail?: string } = {}) =>
    events.publish({
      type: "agent.status",
      agentId,
      data: AgentStatus.parse({
        agentId,
        state,
        ...(extra.taskId ? { currentTaskId: extra.taskId } : {}),
        ...(extra.runId ? { currentRunId: extra.runId } : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
        spentTodayUsd: registry.status(agentId).spentTodayUsd,
      }),
    });

  const notify = (n: { title: string; body: string; priority: "low" | "normal" | "high" | "urgent"; reason: "needs-you" | "important-change" | "summary" | "info"; link?: string }) => {
    if (deps.notifier) deps.notifier.notify(n);
    else events.publish({ type: "notification", data: n });
  };

  const localeOf = (agentId: string): Locale => (registry.get(agentId)?.language as Locale | undefined) ?? locale;

  const updateTask = (task: Task, patch: Partial<Task>): Task => {
    const next = store.put(Task.parse({ ...task, ...patch, updatedAt: nowIso() }));
    publishTask(next);
    return next;
  };

  /** Writes from inside a job only while the job is still the task's current one. */
  const guard = (taskId: string, gen: number) => {
    if (store.state(taskId).gen !== gen) throw new StaleJob();
  };

  function enqueue(taskId: string): void {
    const st = store.state(taskId);
    const next: TaskState = { ...st, gen: st.gen + 1, queuedAt: nowIso() };
    delete next.waitingOn;
    store.saveState(next);
    scheduler.enqueue(TASK_QUEUE, TASK_JOB, { taskId, gen: next.gen });
  }

  /** Signals a waiting task; when no job was parked on the key (lost or not parked yet), enqueues a fresh one. */
  function wake(taskId: string, key: string): void {
    const n = scheduler.signal(key);
    if (n > 0) return;
    const task = store.get(taskId);
    const st = store.state(taskId);
    if (task && !isTerminal(task) && task.status !== "paused" && st.waitingOn === key) enqueue(taskId);
  }

  function depthOf(task: Task): number {
    let depth = 0;
    let cur: Task | undefined = task;
    while (cur?.parentTaskId && depth < 20) {
      cur = store.get(cur.parentTaskId);
      depth++;
    }
    return depth;
  }

  function isAncestor(ancestorId: string, task: Task): boolean {
    let cur: Task | undefined = task;
    for (let i = 0; cur?.parentTaskId && i < 20; i++) {
      if (cur.parentTaskId === ancestorId) return true;
      cur = store.get(cur.parentTaskId);
    }
    return false;
  }

  const isLead = (a: AgentDefinition) =>
    registry.teams().some((tm) => tm.leadAgentId === a.id) || registry.list().some((x) => x.reportsTo === a.id && x.id !== a.id);

  const mayContact = (from: AgentDefinition, to: AgentDefinition) => {
    const list = from.access.mayContact.agents;
    return list.includes("*") || list.includes(to.id) || list.includes(to.slug);
  };

  const teamAllows = (from: AgentDefinition, to: AgentDefinition) => {
    if (from.isChiefOfStaff || !from.teamId || !to.teamId || from.teamId === to.teamId) return true;
    return registry.teams().find((tm) => tm.id === to.teamId)?.otherTeams[from.teamId] === "direct";
  };

  const contactable = (from: AgentDefinition) =>
    registry.list().filter((a) => a.enabled && a.id !== from.id && mayContact(from, a) && teamAllows(from, a));

  // ── understand ───────────────────────────────────────────────────────────────────────
  async function understand(a: Assignment, owner: AgentDefinition): Promise<{ u: Understanding; usage?: Usage }> {
    const fallback = Understanding.parse({ title: firstLine(a.text) || t(owner.language as Locale, "task.untitled"), type: a.type ?? "general", doneWhen: a.doneWhen ?? [] });
    let u = fallback;
    let usage: Usage | undefined;
    if (deps.models) {
      try {
        const res = await deps.models.generate({
          role: limits.classifyRole,
          system: p().render("understand", { language: owner.language }),
          messages: [{ role: "user", parts: [{ type: "text", text: a.text }] }],
          responseSchema: jsonSchemaOf(Understanding),
          temperature: 0,
          agentId: owner.id,
        });
        usage = res.usage;
        const parsed = Understanding.safeParse(res.json ?? parseStructured(res.text, Understanding));
        if (parsed.success) u = parsed.data;
      } catch (err) {
        events.publish({ type: "system", data: { level: "warn", message: `task classification failed, using defaults: ${String(err)}` } });
      }
    }
    return {
      u: {
        ...u,
        ...(a.type ? { type: a.type } : {}),
        ...(a.doneWhen?.length ? { doneWhen: a.doneWhen } : {}),
      },
      ...(usage ? { usage } : {}),
    };
  }

  // ── submit ───────────────────────────────────────────────────────────────────────────
  async function submit(input: Assignment, from: "user" | string, opts: SubmitOptions = {}): Promise<Task> {
    const a = Assignment.parse(input);
    if (opts.parentTaskId) {
      const parent = store.get(opts.parentTaskId);
      if (!parent || isTerminal(parent)) throw new Error(`parent task ${opts.parentTaskId} is not active`);
    }
    const owner = a.toAgentId ? registry.get(a.toAgentId) : registry.chiefOfStaff();
    if (!owner || !owner.enabled) throw new Error(t(locale, "task.noAgent"));
    const { u, usage } = opts.understanding ? { u: opts.understanding, usage: undefined } : await understand(a, owner);
    const goalId = a.goalId ?? (a.type === "goal-review" || u.type === "goal-review" ? GOAL_MARKER.exec(a.text)?.[1] : undefined);
    const attachments = a.attachments.map((f) => `- ${f.name}: ${f.path}`).join("\n");
    const now = nowIso();
    const task = store.put(
      Task.parse({
        id: newId("tsk"),
        title: u.title,
        goal: a.text,
        context: attachments,
        type: u.type,
        doneWhen: u.doneWhen,
        requiredEvidence: u.requiredEvidence,
        ownerAgentId: owner.id,
        createdBy: from,
        ...(opts.parentTaskId ? { parentTaskId: opts.parentTaskId } : {}),
        ...(goalId ? { goalId } : {}),
        priority: a.priority ?? "normal",
        budget: a.budget ?? {},
        ...(a.deadline ? { deadline: a.deadline } : {}),
        status: "queued",
        step: "research",
        claims: [...new Set(u.resources)],
        usage: addUsage({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, usage),
        createdAt: now,
        updatedAt: now,
      }),
    );
    store.saveState({ ...store.state(task.id), understanding: u, ...(opts.threadId ? { threadId: opts.threadId } : {}) });
    store.recordStep(task.id, "understand", u);
    publishTask(task, "task.created");
    enqueue(task.id);
    return task;
  }

  // ── claims ───────────────────────────────────────────────────────────────────────────
  function acquire(task: Task, resources: string[]): ClaimResult {
    return store.tx(() => {
      const take: string[] = [];
      for (const r of resources) {
        const h = store.claimHolder(r);
        if (!h || h.taskId === task.id) {
          if (!h) take.push(r);
          continue;
        }
        const holder = store.get(h.taskId);
        if (!holder || isTerminal(holder)) take.push(r);
        else if (!isAncestor(h.taskId, task)) return { ok: false as const, resource: r, heldByTaskId: h.taskId, heldByAgentId: h.agentId };
      }
      for (const r of take) store.insertClaim({ resource: r, taskId: task.id, agentId: task.ownerAgentId, at: nowIso() });
      return { ok: true as const };
    });
  }

  function releaseClaims(taskId: string): void {
    for (const r of store.releaseClaims(taskId)) scheduler.signal(claimKey(r));
  }

  // ── context for a turn ───────────────────────────────────────────────────────────────
  function canDelegate(owner: AgentDefinition, task: Task, st: TaskState): boolean {
    if (st.understanding?.workAlone) return false;
    if (task.type === "consult") return false;
    if (depthOf(task) >= limits.maxDepth) return false;
    if (st.delegationRounds >= limits.maxDelegationRounds) return false;
    return owner.isChiefOfStaff || owner.autonomy === 3 || isLead(owner);
  }

  const delegateTargets = (owner: AgentDefinition) =>
    contactable(owner).filter((a) => owner.isChiefOfStaff || owner.autonomy === 3 || a.reportsTo === owner.id || (owner.teamId !== undefined && a.teamId === owner.teamId));

  async function buildContext(task: Task, owner: AgentDefinition, st: TaskState, goalReview?: GoalReview): Promise<string[]> {
    const delegate = canDelegate(owner, task, st);
    const roster = (delegate ? delegateTargets(owner) : contactable(owner)).map((a) => `- ${a.slug} (${a.name}): ${a.role}${a.description ? ` — ${a.description}` : ""}`).join("\n") || "-";
    const parent = task.parentTaskId ? store.get(task.parentTaskId) : undefined;
    const ctx: string[] = [
      p().render("task-contract", {
        id: task.id,
        title: task.title,
        goal: task.goal,
        type: task.type,
        context: task.context || "-",
        doneWhen: task.doneWhen.map((d) => `- ${d}`).join("\n") || "-",
        requiredEvidence: task.requiredEvidence.map((d) => `- ${d}`).join("\n") || "-",
        deadline: task.deadline ?? "-",
        budget: task.budget.usdPerTask !== undefined ? `${task.budget.usdPerTask} USD` : "-",
        claims: task.claims.join(", ") || "-",
        parent: parent ? `${parent.title} (${parent.id})` : "-",
        priority: task.priority,
      }),
      p().render(owner.isChiefOfStaff ? "chief-of-staff" : "specialist", {
        roster,
        delegation: delegate ? "yes" : "no",
        workAlone: st.understanding?.workAlone ? "yes" : "no",
        language: owner.language,
      }),
      p().render("work-output", { schema: JSON.stringify(jsonSchemaOf(WorkOutput)), delegation: delegate ? "yes" : "no" }),
    ];
    if (goalReview) ctx.push(p().render("goal-review-context", { review: JSON.stringify(goalReview, null, 2) }));
    if (deps.memory) {
      try {
        ctx.push(...(await deps.memory.contextFor(owner, task.goal)));
      } catch (err) {
        events.publish({ type: "system", data: { level: "warn", message: `memory recall failed: ${String(err)}` } });
      }
    }
    ctx.push(...st.feedback);
    return ctx;
  }

  // ── structured output ────────────────────────────────────────────────────────────────
  async function structure(text: string, task: Task): Promise<{ out?: WorkOutput; unstructured: boolean; usage?: Usage }> {
    const direct = parseStructured(text, WorkOutput);
    if (direct) return { out: direct, unstructured: false };
    if (!text.trim()) return { unstructured: true };
    if (deps.models) {
      try {
        const res = await deps.models.generate({
          role: limits.classifyRole,
          system: p().render("extract-output", {}),
          messages: [{ role: "user", parts: [{ type: "text", text }] }],
          responseSchema: jsonSchemaOf(WorkOutput),
          temperature: 0,
          agentId: task.ownerAgentId,
        });
        const parsed = WorkOutput.safeParse(res.json ?? parseStructured(res.text, WorkOutput));
        if (parsed.success) return { out: parsed.data, unstructured: false, usage: res.usage };
      } catch (err) {
        events.publish({ type: "system", data: { level: "warn", message: `output extraction failed: ${String(err)}` } });
      }
    }
    return { out: WorkOutput.parse({ outcome: "succeeded", summary: proseOf(text) }), unstructured: true };
  }

  // ── delegation ───────────────────────────────────────────────────────────────────────
  function checkDelegation(owner: AgentDefinition, task: Task, st: TaskState, specs: SubtaskSpec[]): { errors: string[]; resolved: { spec: SubtaskSpec; agent: AgentDefinition }[] } {
    const errors: string[] = [];
    const resolved: { spec: SubtaskSpec; agent: AgentDefinition }[] = [];
    if (!canDelegate(owner, task, st)) {
      errors.push(st.understanding?.workAlone ? "This task must be done without colleagues (work alone)." : "You may not delegate this task; do it yourself or report that you are stuck.");
      return { errors, resolved };
    }
    if (specs.length === 0) errors.push("outcome is delegate but no subtasks were given");
    if (specs.length > limits.maxSubtasks) errors.push(`at most ${limits.maxSubtasks} subtasks per round`);
    const allowed = new Set(delegateTargets(owner).map((a) => a.id));
    const claimed = new Map<string, string>();
    for (const spec of specs) {
      const agent = registry.get(spec.agent);
      if (!agent) errors.push(`unknown agent "${spec.agent}"`);
      else if (!agent.enabled) errors.push(`agent "${agent.slug}" is disabled`);
      else if (agent.id === owner.id) errors.push(`do not delegate "${spec.title}" to yourself; do it in this task`);
      else if (!allowed.has(agent.id)) errors.push(`you may not hand work to "${agent.slug}"`);
      else resolved.push({ spec, agent });
      for (const c of spec.claims) {
        const other = claimed.get(c);
        if (other !== undefined && other !== spec.title) errors.push(`"${spec.title}" and "${other}" both change ${c}; give it to one of them`);
        claimed.set(c, spec.title);
      }
    }
    return { errors, resolved };
  }

  async function createSubtasks(task: Task, gen: number, owner: AgentDefinition, resolved: { spec: SubtaskSpec; agent: AgentDefinition }[]): Promise<string[]> {
    const ids: string[] = [];
    for (const { spec, agent } of resolved) {
      // cancel/pause can run between two awaits; no new child for a parent that was stopped meanwhile.
      guard(task.id, gen);
      const child = await submit(
        {
          text: spec.context ? `${spec.goal}\n\n${spec.context}` : spec.goal,
          toAgentId: agent.id,
          ...(task.goalId ? { goalId: task.goalId } : {}),
          priority: task.priority,
          ...(task.deadline ? { deadline: task.deadline } : {}),
          attachments: [],
        },
        owner.id,
        {
          parentTaskId: task.id,
          understanding: Understanding.parse({
            title: spec.title.slice(0, 120),
            type: spec.type ?? "general",
            doneWhen: spec.doneWhen.slice(0, 8),
            requiredEvidence: spec.requiredEvidence.slice(0, 8),
            workAlone: !isLead(agent),
            resources: spec.claims.slice(0, 10),
          }),
        },
      );
      ids.push(child.id);
    }
    return ids;
  }

  function pickColleague(owner: AgentDefinition): AgentDefinition | undefined {
    const options = contactable(owner);
    const byId = (id?: string) => (id ? options.find((a) => a.id === id) : undefined);
    return byId(owner.reportsTo) ?? options.find((a) => a.isChiefOfStaff) ?? (owner.isChiefOfStaff ? undefined : options[0]);
  }

  // ── finishing ────────────────────────────────────────────────────────────────────────
  function finish(task: Task, st: TaskState, outcome: TaskOutcome, summary: string, evidence: Evidence[] = [], followUps: { title: string; at?: string }[] = []): Step {
    guard(task.id, st.gen);
    const done = updateTask(task, {
      status: outcome === "failed" ? "failed" : "done",
      step: "report",
      result: { outcome, summary, evidence, followUps },
    });
    store.recordStep(task.id, "report", done.result);
    store.saveState({ ...st, feedback: [] });
    releaseClaims(task.id);
    setAgentStatus(task.ownerAgentId, "idle");
    const loc = localeOf(task.ownerAgentId);
    if (st.threadId) threads.append({ threadId: st.threadId, role: "agent", agentId: task.ownerAgentId, text: summary, cards: [{ type: "task-result", data: { taskId: task.id, outcome } }] });
    if (!task.parentTaskId) {
      const map = {
        "needs-decision": { key: "notify.needsDecision", reason: "needs-you", priority: "high" },
        failed: { key: "notify.taskFailed", reason: "needs-you", priority: "normal" },
        partially: { key: "notify.taskPartial", reason: "important-change", priority: "normal" },
        succeeded: { key: "notify.taskDone", reason: "summary", priority: "low" },
        "nothing-needed": { key: "notify.taskNothingNeeded", reason: "summary", priority: "low" },
      } as const;
      const n = map[outcome];
      notify({ title: t(loc, n.key, { title: task.title }), body: summary, priority: n.priority, reason: n.reason, link: `/tasks/${task.id}` });
    } else {
      wake(task.parentTaskId, childrenKey(task.parentTaskId));
    }
    return EXIT;
  }

  function askUser(task: Task, st: TaskState, question: string): Step {
    guard(task.id, st.gen);
    const owner = registry.get(task.ownerAgentId);
    if (owner && !owner.access.mayContact.user) {
      return finish(task, st, "failed", t(localeOf(task.ownerAgentId), "task.noUserContact", { reason: st.lastFailure ?? question }));
    }
    updateTask(task, { status: "waiting-user" });
    const next: TaskState = { ...st, question };
    delete next.answer;
    store.saveState(next);
    setAgentStatus(task.ownerAgentId, "waiting-user", { taskId: task.id, detail: question });
    if (st.threadId) threads.append({ threadId: st.threadId, role: "agent", agentId: task.ownerAgentId, text: question, cards: [{ type: "task-question", data: { taskId: task.id } }] });
    notify({ title: t(localeOf(task.ownerAgentId), "notify.question", { title: task.title }), body: question, priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
    return wait(userKey(task.id));
  }

  /** Stuck ladder: retry -> other approach -> ask a colleague -> ask the user -> fail. */
  async function climb(task: Task, owner: AgentDefinition, st: TaskState, reason: string, question?: string): Promise<Step> {
    guard(task.id, st.gen);
    const loc = localeOf(owner.id);
    let rung = LADDER[st.ladder];
    let next: TaskState = { ...st, ladder: st.ladder + 1, lastFailure: reason };
    const lightweight = task.type === "consult";
    if (rung === "ask-colleague") {
      const colleague = lightweight || st.attempts >= limits.maxTurns ? undefined : pickColleague(owner);
      if (colleague) {
        store.recordStep(task.id, "ladder:ask-colleague", { reason, colleague: colleague.slug });
        const consult = await submit(
          { text: p().render("ladder-consult", { title: task.title, goal: task.goal, reason, asker: owner.name }), toAgentId: colleague.id, attachments: [] },
          owner.id,
          { parentTaskId: task.id, understanding: Understanding.parse({ title: t(loc, "consult.title", { title: task.title }).slice(0, 120), type: "consult", workAlone: true }) },
        );
        guard(task.id, st.gen);
        store.saveState({ ...next, consultTaskId: consult.id });
        return CONTINUE;
      }
      rung = "ask-user";
      next = { ...next, ladder: next.ladder + 1 };
    }
    if (rung === "ask-user" && lightweight) rung = undefined;
    if (rung) store.recordStep(task.id, `ladder:${rung}`, { reason });
    if (rung === "retry" || rung === "other-approach") {
      store.saveState({ ...next, feedback: [...next.feedback, p().render(rung === "retry" ? "ladder-retry" : "ladder-other-approach", { reason })].slice(-12) });
      return CONTINUE;
    }
    if (rung === "ask-user") {
      store.saveState(next);
      return askUser(task, next, question ?? reason);
    }
    return finish(task, next, "failed", t(loc, "task.ladderExhausted", { reason }));
  }

  // ── steps ────────────────────────────────────────────────────────────────────────────
  async function workStep(task: Task, st: TaskState, ctl: Parameters<JobHandler>[1]): Promise<Step> {
    const owner = registry.get(task.ownerAgentId);
    const loc = localeOf(task.ownerAgentId);
    if (!owner || !owner.enabled) return finish(task, st, "failed", t(loc, "task.noAgent"));

    if (task.status === "waiting-user") {
      if (st.answer === undefined) return wait(userKey(task.id));
      const fb = p().render("ladder-user-answer", { question: st.question ?? "", answer: st.answer || "-" });
      // The user's answer always gets at least one more turn, even when the question came on the last one.
      const next: TaskState = { ...st, ladder: 0, attempts: Math.min(st.attempts, limits.maxTurns - 1), feedback: [...st.feedback, fb].slice(-12) };
      delete next.answer;
      delete next.question;
      store.saveState(next);
      updateTask(task, { status: "running" });
      return CONTINUE;
    }

    // An approval-paused turn is finished by the engine (durably); a new turn would ask for the same approval again.
    if (task.status === "waiting-approval" && st.currentRunId && !st.awaitedRun) return wait(runKey(st.currentRunId));

    if (st.consultTaskId) {
      const consult = store.get(st.consultTaskId);
      if (consult && !isTerminal(consult)) return wait(childrenKey(task.id));
      const advice = consult?.result?.summary ?? "";
      const next: TaskState = { ...st, feedback: [...st.feedback, p().render("ladder-user-answer", { question: t(loc, "consult.title", { title: task.title }), answer: advice || "-" })].slice(-12) };
      delete next.consultTaskId;
      store.saveState(next);
      return CONTINUE;
    }

    const claim = acquire(task, task.claims);
    if (!claim.ok) {
      if (task.status !== "blocked") updateTask(task, { status: "blocked" });
      store.recordStep(task.id, "research", { blockedOn: claim.resource, heldBy: claim.heldByTaskId });
      return wait(claimKey(claim.resource));
    }

    if ((deps.budget && !deps.budget.allow(owner.id)) || (task.budget.usdPerTask !== undefined && task.usage.costUsd >= task.budget.usdPerTask)) {
      updateTask(task, { status: "paused" });
      setAgentStatus(owner.id, "over-budget", { taskId: task.id });
      notify({ title: t(loc, "notify.overBudget", { title: task.title }), body: task.goal, priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
      return EXIT;
    }

    let goalReview: GoalReview | undefined;
    if (task.type === "goal-review" && task.goalId) {
      goalReview = goals.review(task.goalId);
      if (goalReview && goalReview.status !== "off-track") {
        store.recordStep(task.id, "research", goalReview);
        return finish(task, st, "nothing-needed", `${goalReview.status}: ${goalReview.kpis.map((k) => `${k.name} ${k.current ?? "?"}/${k.target}`).join(", ") || "-"}`);
      }
    }

    if (st.attempts >= limits.maxTurns) return finish(task, st, "failed", t(loc, "task.ladderExhausted", { reason: st.lastFailure ?? `${st.attempts} turns` }));

    let run: RunWithOutput;
    let text: string;
    const awaited = st.awaitedRun;
    if (awaited) {
      run = awaited;
      text = awaited.output ?? "";
      const next: TaskState = { ...st };
      delete next.awaitedRun;
      st = store.saveState(next);
    } else {
      task = updateTask(task, { status: "running", step: task.step === "plan" ? "plan" : "research" });
      const context = await buildContext(task, owner, st, goalReview);
      guard(task.id, st.gen);
      st = store.saveState({ ...st, attempts: st.attempts + 1, heartbeatAt: nowIso() });
      setAgentStatus(owner.id, "working", { taskId: task.id });
      const beat = setInterval(() => {
        ctl.heartbeat();
        const cur = store.state(task.id);
        if (cur.gen === st.gen) store.saveState({ ...cur, heartbeatAt: nowIso() });
      }, limits.heartbeatMs);
      try {
        run = (await deps.runtime.run({ agent: owner, input: task.goal, task, context, signal: ctl.signal })) as RunWithOutput;
      } catch (err) {
        clearInterval(beat);
        if (ctl.signal.aborted) return EXIT;
        guard(task.id, st.gen);
        return climb(store.get(task.id) ?? task, owner, store.state(task.id), err instanceof Error ? err.message : String(err));
      }
      clearInterval(beat);
      text = takeOutput(run);
      guard(task.id, st.gen);
      task = store.get(task.id) ?? task;
      st = store.state(task.id);
      task = updateTask(task, { usage: addUsage(task.usage, run.usage) });
      // A run that has ended (endedAt) already emitted run.finished; waiting for it would park the task forever.
      if (run.endedAt === undefined && (run.status === "waiting-approval" || run.status === "paused" || run.status === "running")) {
        store.saveState({ ...st, currentRunId: run.id });
        updateTask(task, { status: run.status === "waiting-approval" ? "waiting-approval" : "running" });
        setAgentStatus(owner.id, run.status === "waiting-approval" ? "waiting-approval" : "working", { taskId: task.id, runId: run.id });
        if (text) runText.set(run.id, { chunks: [text], at: Date.now() });
        return wait(runKey(run.id));
      }
    }

    if (run.status === "failed" || run.status === "stopped") {
      if (ctl.signal.aborted) return EXIT;
      return climb(task, owner, st, run.error ?? `run ${run.status}`);
    }
    if (run.status === "paused" || run.status === "running" || run.status === "waiting-approval") {
      // The runtime ended the turn without finishing it (budget or usage limit, no model): the user decides.
      updateTask(task, { status: "paused" });
      setAgentStatus(owner.id, "paused", { taskId: task.id, ...(run.error ? { detail: run.error } : {}) });
      notify({ title: t(loc, "notify.paused", { title: task.title }), body: run.error ?? task.goal, priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
      return EXIT;
    }

    const { out, unstructured, usage } = await structure(text, task);
    guard(task.id, st.gen);
    if (usage) task = updateTask(task, { usage: addUsage(task.usage, usage) });
    if (!out) return climb(task, owner, st, "empty answer");

    const fingerprint = hashOf(JSON.stringify([out.outcome, out.summary, out.subtasks.map((s) => [s.agent, s.goal])]));
    // A repeated final answer goes to verify (which grades it); a repeated delegation or question is a loop.
    if ((out.outcome === "delegate" || out.outcome === "ask-user") && st.seen.includes(fingerprint)) {
      return climb(task, owner, st, "repeated the same answer");
    }
    st = store.saveState({ ...st, seen: [...st.seen, fingerprint].slice(-10) });
    store.recordStep(task.id, "research", { findings: out.findings, evidence: out.evidence, unstructured });
    store.recordStep(task.id, "plan", { outcome: out.outcome, plan: out.plan, subtasks: out.subtasks, summary: out.summary });

    switch (out.outcome) {
      case "stuck":
      case "failed":
        return climb(task, owner, st, out.summary || out.outcome, out.question);
      case "ask-user":
        return askUser(task, store.saveState({ ...st, feedback: [] }), out.question ?? out.summary);
      case "delegate": {
        const { errors, resolved } = checkDelegation(owner, task, st, out.subtasks);
        if (errors.length) {
          store.recordStep(task.id, "delegate", { refused: errors });
          store.saveState({ ...st, feedback: [...st.feedback, p().render("delegation-refused", { errors: errors.map((e) => `- ${e}`).join("\n") })].slice(-12) });
          return CONTINUE;
        }
        updateTask(task, { step: "delegate" });
        const ids = await createSubtasks(task, st.gen, owner, resolved);
        guard(task.id, st.gen);
        store.recordStep(task.id, "delegate", { subtasks: ids });
        store.saveState({ ...st, subtaskIds: ids, delegationRounds: st.delegationRounds + 1, feedback: [], output: out });
        return CONTINUE;
      }
      default: {
        store.saveState({ ...st, output: out, ladder: 0, feedback: [], unstructured });
        updateTask(task, { step: "verify" });
        return CONTINUE;
      }
    }
  }

  function delegateStep(task: Task, st: TaskState): Step {
    const children = st.subtaskIds.map((id) => store.get(id)).filter((c): c is Task => c !== undefined);
    if (children.some((c) => !isTerminal(c))) {
      if (task.status !== "running") updateTask(task, { status: "running" });
      return wait(childrenKey(task.id));
    }
    const loc = localeOf(task.ownerAgentId);
    const lines = children
      .map((c) => {
        const r = c.result;
        const agent = registry.get(c.ownerAgentId)?.slug ?? c.ownerAgentId;
        const ev = r?.evidence.map((e) => `    - ${e.claim}${e.value ? `: ${e.value}` : ""}`).join("\n") ?? "";
        const head = c.status === "cancelled" ? t(loc, "task.cancelled") : (r?.outcome ?? c.status);
        return `- [${head}] ${c.title} (${agent}): ${r?.summary ?? ""}${ev ? `\n${ev}` : ""}`;
      })
      .join("\n");
    store.recordStep(task.id, "delegate", { finished: children.map((c) => ({ id: c.id, status: c.status, outcome: c.result?.outcome })) });
    store.saveState({ ...st, subtaskIds: [], feedback: [...st.feedback, p().render("subtask-results", { results: lines })].slice(-12) });
    updateTask(task, { step: "plan" });
    return CONTINUE;
  }

  async function verifyStep(task: Task, st: TaskState): Promise<Step> {
    const out = st.output;
    const loc = localeOf(task.ownerAgentId);
    if (!out) {
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    const issues: string[] = [];
    if (!out.summary.trim()) issues.push(t(loc, "verify.noReason"));
    if (st.unstructured) issues.push(t(loc, "verify.unstructured"));
    const needsEvidence = out.outcome === "succeeded" || out.outcome === "partially";
    if (needsEvidence && task.requiredEvidence.length > 0) {
      if (out.evidence.length === 0) for (const item of task.requiredEvidence) issues.push(t(loc, "verify.missingEvidence", { item }));
      else if (!deps.models) {
        const blob = out.evidence.map((e) => `${e.claim} ${e.value ?? ""} ${e.ref ?? ""} ${e.url ?? ""}`).join(" ").toLowerCase();
        for (const item of task.requiredEvidence) {
          const words = significantWords(item);
          if (words.length && !words.some((w) => blob.includes(w))) issues.push(t(loc, "verify.missingEvidence", { item }));
        }
      }
    }
    if (deps.models && issues.length === 0 && (task.doneWhen.length > 0 || task.requiredEvidence.length > 0)) {
      try {
        const res = await deps.models.generate({
          role: limits.verifyRole,
          system: p().render("verify", {}),
          messages: [{ role: "user", parts: [{ type: "text", text: JSON.stringify({ title: task.title, goal: task.goal, doneWhen: task.doneWhen, requiredEvidence: task.requiredEvidence, result: { outcome: out.outcome, summary: out.summary, evidence: out.evidence } }, null, 2) }] }],
          responseSchema: jsonSchemaOf(Verification),
          temperature: 0,
          agentId: task.ownerAgentId,
        });
        guard(task.id, st.gen);
        task = updateTask(task, { usage: addUsage(task.usage, res.usage) });
        const v = Verification.safeParse(res.json ?? parseStructured(res.text, Verification));
        if (v.success && v.data.verdict === "fail") issues.push(...(v.data.missing.length ? v.data.missing : [v.data.reason || "not done"]));
      } catch (err) {
        events.publish({ type: "system", data: { level: "warn", message: `verification model failed, code checks only: ${String(err)}` } });
      }
    }
    store.recordStep(task.id, "verify", { pass: issues.length === 0, issues });
    if (issues.length === 0) {
      updateTask(task, { step: "report" });
      return CONTINUE;
    }
    if (!st.reworkDone) {
      store.recordStep(task.id, "rework", { issues });
      const next: TaskState = { ...st, reworkDone: true, feedback: [p().render("rework", { issues: issues.map((i) => `- ${i}`).join("\n"), previous: out.summary })] };
      delete next.output;
      store.saveState(next);
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    const outcome: TaskOutcome = out.outcome === "needs-decision" ? "needs-decision" : "partially";
    store.saveState({ ...st, output: { ...out, outcome, summary: `${out.summary}\n\n${t(loc, "verify.notConfirmed", { missing: issues.join("; ") })}`.trim() } });
    updateTask(task, { step: "report" });
    return CONTINUE;
  }

  function reportStep(task: Task, st: TaskState): Step {
    const out = st.output;
    if (!out) {
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    const outcome: TaskOutcome = TASK_OUTCOMES.has(out.outcome) ? (out.outcome as TaskOutcome) : "partially";
    return finish(task, st, outcome, out.summary, out.evidence.map((e) => toEvidence(e, task.ownerAgentId)), out.followUps);
  }

  async function advance(taskId: string, gen: number, ctl: Parameters<JobHandler>[1]): Promise<Step> {
    const maxSteps = limits.maxTurns * 8 + 20;
    for (let i = 0; i < maxSteps; i++) {
      guard(taskId, gen);
      const task = store.get(taskId);
      const st = store.state(taskId);
      if (!task || isTerminal(task) || task.status === "paused") return EXIT;
      let step: Step;
      switch (task.step) {
        case "understand":
        case "research":
        case "plan":
          step = await workStep(task, st, ctl);
          break;
        case "delegate":
          step = st.subtaskIds.length ? delegateStep(task, st) : (updateTask(task, { step: "plan" }), CONTINUE);
          break;
        case "verify":
          step = await verifyStep(task, st);
          break;
        case "report":
          step = reportStep(task, st);
          break;
      }
      if (step.kind !== "continue") return step;
    }
    throw new Error(`task did not settle within ${maxSteps} steps`);
  }

  const handle: JobHandler = async (job: Job, ctl) => {
    const taskId = String(job.payload.taskId ?? "");
    const gen = Number(job.payload.gen ?? 0);
    const st = store.state(taskId);
    if (st.gen !== gen) return { stale: true };
    const started: TaskState = { ...st, heartbeatAt: nowIso() };
    delete started.waitingOn;
    store.saveState(started);
    let step: Step;
    try {
      step = await advance(taskId, gen, ctl);
    } catch (err) {
      if (err instanceof StaleJob) return { stale: true };
      const task = store.get(taskId);
      events.publish({ type: "system", data: { level: "error", message: `task ${taskId} crashed: ${err instanceof Error ? err.message : String(err)}` } });
      if (task && !isTerminal(task) && store.state(taskId).gen === gen) finish(task, store.state(taskId), "failed", err instanceof Error ? err.message : String(err));
      return { error: true };
    }
    if (step.kind === "wait") {
      const cur = store.state(taskId);
      if (cur.gen !== gen) return { stale: true };
      store.saveState({ ...cur, waitingOn: step.key });
      ctl.wait(step.key);
    }
    return { ok: true };
  };
  scheduler.registerHandler(TASK_JOB, handle);

  // ── public control ───────────────────────────────────────────────────────────────────
  function bumpGen(taskId: string): TaskState {
    const st = store.state(taskId);
    return store.saveState({ ...st, gen: st.gen + 1 });
  }

  async function stopCurrentRun(st: TaskState) {
    if (!st.currentRunId) return;
    try {
      await deps.runtime.stop(st.currentRunId);
    } catch {
      // the run may already have ended
    }
  }

  async function cancel(taskId: string): Promise<void> {
    const task = store.get(taskId);
    if (!task || isTerminal(task)) return;
    const prev = store.state(taskId);
    bumpGen(taskId);
    updateTask(task, { status: "cancelled" });
    store.recordStep(taskId, "report", { cancelled: true });
    for (const child of store.children(taskId)) await cancel(child.id);
    await stopCurrentRun(prev);
    releaseClaims(taskId);
    setAgentStatus(task.ownerAgentId, "idle");
    if (prev.waitingOn) scheduler.signal(prev.waitingOn);
    if (task.parentTaskId) wake(task.parentTaskId, childrenKey(task.parentTaskId));
  }

  async function pause(taskId: string): Promise<void> {
    const task = store.get(taskId);
    if (!task || isTerminal(task) || task.status === "paused") return;
    const prev = store.state(taskId);
    bumpGen(taskId);
    updateTask(task, { status: "paused" });
    for (const child of store.children(taskId)) await pause(child.id);
    await stopCurrentRun(prev);
    setAgentStatus(task.ownerAgentId, "paused", { taskId });
    if (prev.waitingOn) scheduler.signal(prev.waitingOn);
  }

  async function resume(taskId: string): Promise<void> {
    const task = store.get(taskId);
    if (!task) return;
    if (task.status === "cancelled" || task.status === "done") return;
    if (task.status === "failed") {
      if (task.parentTaskId) return;
      const st = store.state(taskId);
      const next: TaskState = { ...st, attempts: 0, ladder: 0, reworkDone: false, delegationRounds: 0, feedback: [], seen: [], subtaskIds: [] };
      delete next.output;
      store.saveState(next);
      const { result: _drop, ...rest } = task;
      store.put(Task.parse({ ...rest, status: "queued", step: "research", updatedAt: nowIso() }));
      publishTask(store.get(taskId) ?? task);
      enqueue(taskId);
      return;
    }
    if (task.status === "waiting-user") {
      await answer(taskId, "");
      return;
    }
    if (task.status === "paused") {
      updateTask(task, { status: "queued" });
      for (const child of store.children(taskId)) if (child.status === "paused") await resume(child.id);
    } else if (task.status === "running") {
      // A turn in progress: a second job would run the same agent on the same task twice.
      const st = store.state(taskId);
      if (!st.waitingOn && Date.now() - Date.parse(st.heartbeatAt ?? task.updatedAt) <= limits.staleMs) return;
    }
    enqueue(taskId);
  }

  async function answer(taskId: string, text: string): Promise<Task> {
    const task = store.get(taskId);
    if (!task) throw new Error(`unknown task ${taskId}`);
    if (task.status !== "waiting-user") throw new Error(`task ${taskId} is not waiting for an answer (status ${task.status})`);
    const st = store.state(taskId);
    store.saveState({ ...st, answer: text });
    if (st.threadId && text) threads.append({ threadId: st.threadId, role: "user", text, cards: [] });
    wake(taskId, userKey(taskId));
    return store.get(taskId) ?? task;
  }

  function claim(taskId: string, resources: string[]): ClaimResult {
    const task = store.get(taskId);
    if (!task || isTerminal(task)) throw new Error(`no active task ${taskId}`);
    const res = acquire(task, resources);
    if (res.ok) {
      const claims = [...new Set([...task.claims, ...resources])];
      if (claims.length !== task.claims.length) updateTask(task, { claims });
    }
    return res;
  }

  function waitSatisfied(task: Task, st: TaskState): boolean {
    const key = st.waitingOn;
    if (!key) return false;
    if (key === childrenKey(task.id)) {
      const ids = st.consultTaskId ? [st.consultTaskId] : st.subtaskIds;
      return ids.every((id) => {
        const c = store.get(id);
        return !c || isTerminal(c);
      });
    }
    if (key === userKey(task.id)) return st.answer !== undefined;
    if (key.startsWith("claim:")) {
      const h = store.claimHolder(key.slice("claim:".length));
      const holder = h ? store.get(h.taskId) : undefined;
      return !holder || isTerminal(holder);
    }
    if (key.startsWith("run:")) return st.awaitedRun !== undefined;
    return false;
  }

  /** A job still in the scheduler's queue is not stale: re-enqueueing it would only push the task further back. */
  const jobStarted = (st: TaskState) => !st.queuedAt || (st.heartbeatAt !== undefined && st.heartbeatAt >= st.queuedAt);

  function sweep(): number {
    let woken = 0;
    const now = Date.now();
    for (const task of store.unfinished()) {
      if (task.status === "paused") continue;
      const st = store.state(task.id);
      if (st.waitingOn) {
        if (waitSatisfied(task, st)) {
          wake(task.id, st.waitingOn);
          woken++;
        }
      } else if (jobStarted(st) && now - Date.parse(st.heartbeatAt ?? task.updatedAt) > limits.staleMs) {
        enqueue(task.id);
        woken++;
      }
    }
    return woken;
  }

  function recover(): number {
    let n = 0;
    for (const task of store.unfinished()) {
      if (task.status === "paused") continue;
      enqueue(task.id);
      n++;
    }
    return n;
  }

  let watchdog: ReturnType<typeof setInterval> | undefined;
  /** Thread of the chat turn an agent is in, so tasks it creates from the chat report back there. */
  const chatThreadOf = new Map<string, string>();

  // ── chat ─────────────────────────────────────────────────────────────────────────────
  async function chat(input: { text: string; agentId?: string; threadId?: string; channel?: ChannelKind }): Promise<{ run: Run; threadId: string }> {
    const agent = input.agentId ? registry.get(input.agentId) : registry.chiefOfStaff();
    if (!agent || !agent.enabled) throw new Error(t(locale, "task.noAgent"));
    const threadId = input.threadId ?? threads.create(agent.id, firstLine(input.text, 60) || t(agent.language as Locale, "task.untitled"), input.channel ?? "app").id;
    const history = limits.chatHistory > 0 ? threads.messages(threadId, limits.chatHistory) : [];
    threads.append({ threadId, role: "user", text: input.text, cards: [] });
    const roster = contactable(agent).map((a) => `- ${a.slug} (${a.name}): ${a.role}`).join("\n") || "-";
    const context = [p().render("chat", { roster, language: agent.language, chief: agent.isChiefOfStaff ? "yes" : "no" })];
    if (deps.memory) {
      try {
        context.push(...(await deps.memory.contextFor(agent, input.text)));
      } catch {
        // recall is best effort for chat
      }
    }
    if (history.length) context.push(p().render("chat-history", { history: history.map((m) => `${m.role}: ${m.text}`).join("\n") }));
    setAgentStatus(agent.id, "working");
    chatThreadOf.set(agent.id, threadId);
    let run: RunWithOutput;
    try {
      run = (await deps.runtime.run({ agent, input: input.text, threadId, context })) as RunWithOutput;
    } finally {
      if (chatThreadOf.get(agent.id) === threadId) chatThreadOf.delete(agent.id);
      setAgentStatus(agent.id, "idle");
    }
    const text = takeOutput(run);
    if (text.trim()) threads.append({ threadId, role: "agent", agentId: agent.id, runId: run.id, text, cards: [] });
    return { run, threadId };
  }


  // ── tools for agents ─────────────────────────────────────────────────────────────────
  const TaskCreateInput = z.object({
    text: z.string().min(1),
    toAgent: z.string().optional(),
    doneWhen: z.array(z.string()).optional(),
    priority: z.enum(["low", "normal", "high", "important"]).optional(),
  });
  const TaskStatusInput = z.object({ taskId: z.string().min(3) });
  const ClaimInput = z.object({ resources: z.array(z.string().min(3)).min(1).max(10) });

  function tools(): { descriptor: ToolDescriptor; handler: ToolHandler }[] {
    const descriptor = (id: string, description: string, schema: z.ZodType, action: ToolDescriptor["action"]): ToolDescriptor => ({
      id,
      name: id,
      description,
      inputSchema: jsonSchemaOf(schema),
      capabilities: [],
      action,
      source: "core",
      requiresChangeProposal: false,
      deferred: false,
    });
    return [
      {
        descriptor: descriptor("task_create", p().get("tool-task-create"), TaskCreateInput, "write"),
        handler: async (input, ctx) => {
          const a = TaskCreateInput.parse(input);
          if (ctx.taskId) throw new Error("inside a task, hand work to colleagues with outcome \"delegate\" in your result");
          const target = a.toAgent ? registry.get(a.toAgent) : ctx.agent;
          if (!target || !target.enabled) throw new Error(`unknown or disabled agent "${a.toAgent ?? ""}"`);
          if (target.id !== ctx.agent.id && !(mayContact(ctx.agent, target) && teamAllows(ctx.agent, target))) {
            throw new Error(`you may not hand work to "${target.slug}"`);
          }
          const threadId = runThread.get(ctx.runId) ?? chatThreadOf.get(ctx.agent.id);
          const task = await submit(
            { text: a.text, toAgentId: target.id, ...(a.doneWhen ? { doneWhen: a.doneWhen } : {}), ...(a.priority ? { priority: a.priority } : {}), attachments: [] },
            ctx.agent.id,
            threadId ? { threadId } : {},
          );
          return { taskId: task.id, owner: target.slug, title: task.title, doneWhen: task.doneWhen };
        },
      },
      {
        descriptor: descriptor("task_status", p().get("tool-task-status"), TaskStatusInput, "read"),
        handler: async (input, ctx) => {
          const { taskId } = TaskStatusInput.parse(input);
          const task = store.get(taskId);
          const visible = task && (ctx.agent.isChiefOfStaff || task.ownerAgentId === ctx.agent.id || task.createdBy === ctx.agent.id || (ctx.taskId !== undefined && isAncestor(ctx.taskId, task)));
          if (!task || !visible) throw new Error(`no visible task ${taskId}`);
          const brief = (x: Task) => ({ id: x.id, title: x.title, owner: registry.get(x.ownerAgentId)?.slug ?? x.ownerAgentId, status: x.status, step: x.step, result: x.result });
          return { ...brief(task), doneWhen: task.doneWhen, subtasks: store.children(taskId).map(brief) };
        },
      },
      {
        descriptor: descriptor("resource_claim", p().get("tool-resource-claim"), ClaimInput, "read"),
        handler: async (input, ctx) => {
          const { resources } = ClaimInput.parse(input);
          if (!ctx.taskId) throw new Error("resources can only be claimed for a task");
          const res = claim(ctx.taskId, resources);
          if (res.ok) return { ok: true, claimed: resources };
          const holder = store.get(res.heldByTaskId);
          return { ok: false, resource: res.resource, heldBy: registry.get(res.heldByAgentId)?.slug ?? res.heldByAgentId, task: holder?.title, advice: "wait for that task or coordinate through the chief of staff; do not change this resource now" };
        },
      },
    ];
  }

  return {
    submit,
    tools,
    getTask: (id) => store.get(id),
    listTasks: (filter) => store.list(filter ?? {}),
    cancel,
    pause,
    resume,
    chat,
    goals,
    answer,
    claim,
    subtasks: (id) => store.children(id),
    steps: (id) => store.steps(id),
    state: (id) => store.state(id),
    recover,
    sweep,
    start(opts = {}) {
      const recovered = recover();
      const every = opts.watchdogMs ?? 60_000;
      if (every > 0 && !watchdog) {
        watchdog = setInterval(() => sweep(), every);
        watchdog.unref?.();
      }
      return { recovered };
    },
    stop() {
      if (watchdog) clearInterval(watchdog);
      watchdog = undefined;
    },
  };
}
