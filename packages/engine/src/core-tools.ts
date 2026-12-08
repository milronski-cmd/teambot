import type { z } from "zod";
import { nowIso, type ToolDescriptor, type ToolHandler } from "@teambot/contracts";
import type { ToolDoc } from "./prompts.ts";
import {
  AskUserInput,
  ChangeProposeInput,
  DelegateInput,
  jsonSchemaFor,
  MemorySearchInput,
  MemoryWriteInput,
  parseInput,
  SkillFeedbackInput,
  SkillLoadInput,
  TaskReportInput,
  toEvidence,
} from "./schemas.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";

export const CORE_TOOL_IDS = [
  "skill_load",
  "skill_feedback",
  "memory_search",
  "memory_write",
  "task_report",
  "ask_user",
  "delegate",
  "change_propose",
] as const;

interface CoreTool {
  id: (typeof CORE_TOOL_IDS)[number];
  schema: z.ZodType;
  handler: (st: ActiveRun, input: unknown) => Promise<unknown>;
}

/**
 * The engine's own tools. They only touch TeamBot itself (skills, memory, tasks, the change ledger),
 * never the outside world, so they are registered as action "read" without capabilities; the
 * ToolGate still sees and audits every call. A tool is registered only when its service is wired.
 */
export function coreTools(ctx: EngineCtx, docs: Map<string, ToolDoc>): { descriptor: ToolDescriptor; handler: ToolHandler }[] {
  const { deps } = ctx;
  const tools: CoreTool[] = [];

  if (deps.skills) {
    const skills = deps.skills;
    tools.push({
      id: "skill_load",
      schema: SkillLoadInput,
      handler: async (st, raw) => {
        const { skillId } = parseInput(SkillLoadInput, raw, "skill_load");
        const already = st.loadedSkill(skillId);
        if (already) return { skillId, version: already.version, alreadyLoaded: true };
        const loaded = await skills.load(skillId, st.run.id);
        if (st.recordSkillLoad(skillId, loaded.version)) ctx.emit(st, "run.skill.loaded", { skillId, version: loaded.version });
        return { skillId, version: loaded.version, body: loaded.body, references: loaded.references };
      },
    });
    tools.push({
      id: "skill_feedback",
      schema: SkillFeedbackInput,
      handler: async (st, raw) => {
        const f = parseInput(SkillFeedbackInput, raw, "skill_feedback");
        const loaded = st.loadedSkill(f.skillId);
        if (!loaded) throw new Error(`Skill ${f.skillId} was not loaded in this run; only loaded skills can be rated.`);
        skills.feedback({ skillId: f.skillId, version: loaded.version, runId: st.run.id, agentId: st.agent.id, verdict: f.verdict, reason: f.reason });
        return { recorded: true };
      },
    });
  }

  if (deps.memory) {
    const memory = deps.memory;
    tools.push({
      id: "memory_search",
      schema: MemorySearchInput,
      handler: async (st, raw) => {
        const q = parseInput(MemorySearchInput, raw, "memory_search");
        const hits = await memory.search({
          query: q.query,
          agentId: st.agent.id,
          ...(q.kinds ? { kinds: q.kinds } : {}),
          includeExpired: false,
          limit: q.limit ?? 8,
        });
        return hits.map((h) => ({
          id: h.item.id,
          kind: h.item.kind,
          ...(h.item.title ? { title: h.item.title } : {}),
          content: h.item.content,
          confidence: h.item.confidence,
          source: h.item.source.url ?? h.item.source.ref ?? h.item.source.kind,
          ...(h.item.validUntil ? { validUntil: h.item.validUntil } : {}),
          score: h.score,
        }));
      },
    });
    tools.push({
      id: "memory_write",
      schema: MemoryWriteInput,
      handler: async (st, raw) => {
        const m = parseInput(MemoryWriteInput, raw, "memory_write");
        const level = m.scope ?? "private";
        const item = memory.write(
          {
            kind: m.kind,
            scope: { level, agentId: st.agent.id, ...(st.agent.teamId ? { teamId: st.agent.teamId } : {}) },
            ...(m.title ? { title: m.title } : {}),
            content: m.content,
            source: { kind: "agent", ref: st.run.id, at: nowIso() },
            confidence: m.confidence ?? 0.7,
            entityIds: [],
            tags: m.tags ?? [],
            pinned: false,
          },
          st.agent.id,
        );
        return { id: item.id, kind: item.kind };
      },
    });
  }

  tools.push({
    id: "task_report",
    schema: TaskReportInput,
    handler: async (st, raw) => {
      const r = parseInput(TaskReportInput, raw, "task_report");
      if (st.report?.by === "agent") throw new Error("task_report was already called in this run.");
      const evidence = (r.evidence ?? []).map(toEvidence);
      if (r.outcome === "nothing-needed" && evidence.length === 0) {
        throw new Error('Outcome "nothing-needed" needs evidence that shows nothing should change. Add at least one evidence item.');
      }
      const required = st.task?.requiredEvidence ?? [];
      if ((r.outcome === "succeeded" || r.outcome === "partially") && required.length > 0 && evidence.length === 0) {
        throw new Error(`This task requires evidence (${required.join("; ")}). Add the evidence items to the report.`);
      }
      st.report = { outcome: r.outcome, summary: r.summary, evidence, followUps: r.followUps ?? [], by: "agent" };
      st.end ??= { status: "succeeded" };
      return { recorded: true, outcome: r.outcome };
    },
  });

  tools.push({
    id: "ask_user",
    schema: AskUserInput,
    handler: async (st, raw) => {
      const q = parseInput(AskUserInput, raw, "ask_user");
      if (!st.agent.access.mayContact.user) throw new Error("This agent may not contact the user.");
      const options = q.options ?? [];
      if (deps.askUser) {
        const answer = await deps.askUser({
          agent: st.agent,
          runId: st.run.id,
          ...(st.task ? { taskId: st.task.id } : {}),
          ...(st.threadId ? { threadId: st.threadId } : {}),
          question: q.question,
          options,
          signal: st.signal,
        });
        if (answer !== undefined) return { answer };
      }
      st.report = {
        outcome: "needs-decision",
        summary: q.question,
        evidence: [],
        followUps: [],
        question: { text: q.question, options },
        by: "engine",
        reason: "asked-user",
      };
      st.end = { status: "paused" };
      return { asked: true, note: "The question was handed to the user; this run pauses until they answer." };
    },
  });

  if (deps.delegate) {
    const delegate = deps.delegate;
    tools.push({
      id: "delegate",
      schema: DelegateInput,
      handler: async (st, raw) => {
        const d = parseInput(DelegateInput, raw, "delegate");
        const allowed = st.agent.access.mayContact.agents;
        if (!allowed.includes("*") && !allowed.includes(d.to)) throw new Error(`This agent may not hand work to ${d.to}.`);
        if (d.to === st.agent.id || d.to === st.agent.slug) throw new Error("An agent cannot delegate to itself.");
        return delegate({
          from: st.agent,
          runId: st.run.id,
          ...(st.task ? { parentTaskId: st.task.id } : {}),
          to: d.to,
          assignment: {
            text: `${d.title}\n\n${d.goal}`,
            ...(d.type ? { type: d.type } : {}),
            ...(d.doneWhen ? { doneWhen: d.doneWhen } : {}),
            ...(d.priority ? { priority: d.priority } : {}),
            ...(st.task?.goalId ? { goalId: st.task.goalId } : {}),
            attachments: [],
          },
          wait: d.wait ?? true,
          signal: st.signal,
        });
      },
    });
  }

  if (deps.changes) {
    const changes = deps.changes;
    tools.push({
      id: "change_propose",
      schema: ChangeProposeInput,
      handler: async (st, raw) => {
        const p = parseInput(ChangeProposeInput, raw, "change_propose");
        const rec = await changes.propose(st.agent.id, { ...p, evidence: p.evidence.map(toEvidence) }, st.task?.id);
        return {
          id: rec.id,
          status: rec.status,
          ...(rec.rejectionReason ? { rejectionReason: rec.rejectionReason } : {}),
          ...(rec.cooldownUntil ? { cooldownUntil: rec.cooldownUntil } : {}),
        };
      },
    });
  }

  return tools.map((t) => {
    const doc = docs.get(t.id);
    const descriptor: ToolDescriptor = {
      id: t.id,
      name: t.id,
      description: doc?.description ?? "",
      inputSchema: jsonSchemaFor(t.schema, doc),
      capabilities: [],
      action: "read",
      source: "core",
      requiresChangeProposal: false,
      deferred: false,
    };
    const handler: ToolHandler = (input, tctx) => t.handler(ctx.activeRun(tctx.runId, tctx.agent.id), input);
    return { descriptor, handler };
  });
}
