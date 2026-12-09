import {
  Assignment,
  ChangeProposal,
  Goal,
  KpiReading,
  MemoryItem,
  newId,
  nowIso,
  Run,
  type AgentDefinition,
  type ChatMessage,
  type Orchestrator,
  type Task,
  type TeamBotEvent,
} from "@teambot/contracts";
import { z } from "zod";
import type { ScenarioClock } from "./clock.ts";
import { skillFixturePath } from "./fixtures.ts";
import { resolveRefs, type RefContext } from "./refs.ts";
import { need, type EvalServices } from "./services.ts";
import type { Step } from "./types.ts";

export interface StepContext {
  refs: RefContext;
  events: TeamBotEvent[];
  agents: AgentDefinition[];
  fixturesDir: string;
  timeoutMs: number;
  clock: ScenarioClock;
}

const SETTLED: Task["status"][] = ["done", "failed", "cancelled", "blocked", "waiting-user", "waiting-approval", "paused"];
const FINAL: Task["status"][] = ["done", "failed", "cancelled", "blocked", "waiting-user", "paused"];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Bounds one service call, so an implementation that never settles fails its step instead of stalling the whole run. */
export function within<T>(what: string, ms: number, work: Promise<T> | T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms in ${what}`)), ms);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
}

async function quiet(events: TeamBotEvent[], ms = 40, maxMs = 2000): Promise<void> {
  const until = Date.now() + maxMs;
  let seen = events.length;
  while (Date.now() < until) {
    await sleep(ms);
    if (events.length === seen) return;
    seen = events.length;
  }
}

async function waitForTask(orch: Orchestrator, id: string, ctx: StepContext, settled = SETTLED): Promise<Task> {
  const until = Date.now() + ctx.timeoutMs;
  for (;;) {
    const t = orch.getTask(id);
    if (t && settled.includes(t.status)) {
      await quiet(ctx.events);
      return orch.getTask(id) ?? t;
    }
    if (Date.now() > until) throw new Error(`timeout after ${ctx.timeoutMs}ms waiting for task ${id} (status ${t?.status ?? "unknown"})`);
    await sleep(15);
  }
}

async function waitForRun(run: Run, ctx: StepContext): Promise<{ run: Run; reply: string }> {
  const until = Date.now() + ctx.timeoutMs;
  for (;;) {
    const finished = ctx.events.find((e) => e.type === "run.finished" && e.data.id === run.id);
    if (finished?.type === "run.finished" || run.endedAt) {
      await quiet(ctx.events);
      const reply = ctx.events
        .filter((e) => e.type === "run.text" && e.runId === run.id)
        .map((e) => (e.type === "run.text" ? e.data.delta : ""))
        .join("");
      const final = finished?.type === "run.finished" ? finished.data : run;
      return { run: final, reply: reply || final.output || "" };
    }
    if (Date.now() > until) throw new Error(`timeout after ${ctx.timeoutMs}ms waiting for run ${run.id}`);
    await sleep(15);
  }
}

function agentBy(ctx: StepContext, slug: string): AgentDefinition {
  const id = ctx.refs.agentIds[slug];
  const a = ctx.agents.find((x) => x.id === id || x.slug === slug);
  if (!a) throw new Error(`unknown fixture agent "${slug}"`);
  return a;
}

const taskId = (v: unknown): string | undefined =>
  typeof v === "string" ? v : v && typeof v === "object" && "id" in v && typeof (v as { id: unknown }).id === "string" ? (v as { id: string }).id : undefined;

const NewMemoryItem = MemoryItem.omit({ id: true, createdAt: true, updatedAt: true }).extend({ id: z.string().optional() });

function memoryItem(raw: Record<string, unknown>, ctx: StepContext): z.infer<typeof NewMemoryItem> {
  return NewMemoryItem.parse({ kind: "fact", scope: { level: "global" }, source: { kind: "user", at: nowIso(ctx.clock.now) }, ...raw });
}

const transcriptOf = (t: { role: "user" | "assistant"; text: string }[]): ChatMessage[] => t.map((m) => ({ role: m.role, parts: [{ type: "text", text: m.text }] }));

/** Runs one scenario step against the services and returns the value saved under the step's `as`. */
export async function runStep(raw: Step, svc: EvalServices, ctx: StepContext): Promise<unknown> {
  const step = resolveRefs(raw, ctx.refs) as Step;
  return step.at ? ctx.clock.at(step.at, () => execute(step, svc, ctx)) : execute(step, svc, ctx);
}

async function execute(step: Step, svc: EvalServices, ctx: StepContext): Promise<unknown> {
  const now = () => nowIso(ctx.clock.now);
  switch (step.do) {
    case "submit": {
      const orch = need(svc, "orchestrator");
      const assignment = Assignment.parse({
        text: step.text,
        ...(step.toAgent ? { toAgentId: agentBy(ctx, step.toAgent).id } : {}),
        ...(step.type ? { type: step.type } : {}),
        ...(step.doneWhen ? { doneWhen: step.doneWhen } : {}),
      });
      const task = await within("orchestrator.submit", ctx.timeoutMs, orch.submit(assignment, step.from));
      return step.wait ? waitForTask(orch, task.id, ctx) : task;
    }
    case "waitTask": {
      const id = taskId(step.task);
      if (!id) throw new Error(`waitTask: ${String(step.task)} is not a task`);
      return waitForTask(need(svc, "orchestrator"), id, ctx, FINAL);
    }
    case "chat": {
      const orch = need(svc, "orchestrator");
      const res = await within("orchestrator.chat", ctx.timeoutMs, orch.chat({ text: step.text, ...(step.agent ? { agentId: agentBy(ctx, step.agent).id } : {}) }));
      const done = await waitForRun(res.run, ctx);
      return { ...done, threadId: res.threadId };
    }
    case "deliberate": {
      const council = need(svc, "council");
      return within("council.deliberate", ctx.timeoutMs, council.deliberate(step.proposal as Parameters<typeof council.deliberate>[0]));
    }
    case "proposeChange":
      return within("ledger.propose", ctx.timeoutMs, need(svc, "ledger").propose(agentBy(ctx, step.agent).id, ChangeProposal.parse(step.proposal), step.taskId));
    case "markApplied":
      return need(svc, "ledger").markApplied(step.id, step.baseline);
    case "evaluateChange":
      return within("ledger.evaluate", ctx.timeoutMs, need(svc, "ledger").evaluate(step.id, step.result, step.baseline === undefined ? undefined : { baseline: step.baseline }));
    case "changeStats":
      return need(svc, "ledger").stats(step.agent ? { agentId: agentBy(ctx, step.agent).id } : undefined);
    case "approvalDecide": {
      const approvals = need(svc, "approvals");
      const agentId = step.agent ? agentBy(ctx, step.agent).id : undefined;
      const until = Date.now() + ctx.timeoutMs;
      for (;;) {
        const pending = approvals.pending().find((a) => !agentId || a.agentId === agentId);
        if (pending) return approvals.decide(pending.id, step.approve, step.scope, "dashboard");
        if (Date.now() > until) throw new Error(`timeout after ${ctx.timeoutMs}ms waiting for a pending approval${agentId ? ` of ${agentId}` : ""}`);
        await sleep(15);
      }
    }
    case "memoryWrite":
      return need(svc, "memory").write(memoryItem(step.item, ctx), step.actor);
    case "memorySupersede":
      return need(svc, "memory").supersede(step.oldId, memoryItem(step.next, ctx), step.actor);
    case "memoryForget":
      need(svc, "memory").forget(step.id, step.actor);
      return undefined;
    case "memoryUndo": {
      const mem = need(svc, "memory");
      const entry = mem
        .history(step.itemId)
        .filter((j) => !j.undone)
        .sort((a, b) => b.at.localeCompare(a.at))[0];
      if (!entry) throw new Error(`no journal entry for ${step.itemId}`);
      mem.undo(entry.id, step.actor);
      return entry;
    }
    case "memoryGet":
      return need(svc, "memory").get(step.id) ?? null;
    case "memoryHistory":
      return need(svc, "memory").history(step.id);
    case "memorySearch":
      return within("memory.search", ctx.timeoutMs, need(svc, "memory").search({ includeExpired: false, limit: 12, ...step.search } as Parameters<NonNullable<EvalServices["memory"]>["search"]>[0]));
    case "memoryContext":
      return within(
        "memory.contextFor",
        ctx.timeoutMs,
        need(svc, "memory").contextFor(agentBy(ctx, step.agent), step.query, {
          ...(step.maxTokens ? { maxTokens: step.maxTokens } : {}),
          ...(step.sessionId ? { sessionId: step.sessionId } : {}),
        }),
      );
    case "memoryCapture":
      return within("memory.captureFromTurn", ctx.timeoutMs, need(svc, "memory").captureFromTurn(agentBy(ctx, step.agent), transcriptOf(step.transcript), step.runId));
    case "memoryJournal":
      return need(svc, "memory").journal(step.limit);
    case "memoryDream":
      return within("memory.dream", ctx.timeoutMs, need(svc, "memory").dream());
    case "memoryUndoBatch":
      return need(svc, "memory").undoBatch(step.batchId, step.actor);
    case "skillInstall":
      return within("skills.install", ctx.timeoutMs, need(svc, "skills").install({ kind: "file", ref: skillFixturePath(ctx.fixturesDir, step.fixture) }));
    case "skillOffer": {
      const offer = await within("skills.offer", ctx.timeoutMs, need(svc, "skills").offer(agentBy(ctx, step.agent), { type: step.taskType, text: step.text }));
      return { ...offer, ids: [...offer.required, ...offer.fixed, ...offer.suggested.map((s) => s.skillId)], suggestedIds: offer.suggested.map((s) => s.skillId) };
    }
    case "skillLoad":
      return within("skills.load", ctx.timeoutMs, need(svc, "skills").load(step.skillId, step.runId, step.agent ? agentBy(ctx, step.agent).id : undefined));
    case "skillAssert":
      return need(svc, "skills").assertRequiredLoaded(step.taskType, step.runId);
    case "skillBody":
      return within("skills.body", ctx.timeoutMs, need(svc, "skills").body(step.skillId));
    case "skillProposeVersion":
      return within("skills.proposeVersion", ctx.timeoutMs, need(svc, "skills").proposeVersion(step.skillId, step.body, step.rationale));
    case "knowledgeReflect": {
      const agent = agentBy(ctx, step.agent);
      const at = now();
      const run = Run.parse({
        id: newId("run"),
        agentId: agent.id,
        model: agent.model.primary,
        status: "succeeded",
        report: { outcome: step.outcome, summary: step.summary, by: "agent" },
        startedAt: at,
        endedAt: at,
      });
      return within("knowledge.reflect", ctx.timeoutMs, need(svc, "knowledge").reflect(run, transcriptOf(step.transcript)));
    }
    case "goalUpsert": {
      const at = now();
      return need(svc, "orchestrator").goals.upsert(Goal.parse({ createdAt: at, updatedAt: at, ...step.goal }));
    }
    case "kpiReading":
      need(svc, "orchestrator").goals.recordReading(KpiReading.parse(step.reading));
      return undefined;
  }
}
