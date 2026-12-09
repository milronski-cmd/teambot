import {
  callWithApproval,
  Evidence,
  newId,
  Run,
  RunOutcome,
  RunReport,
  SubtaskSpec,
  ToolCall,
  type AgentDefinition,
  type ApprovalService,
  type ChatMessage,
  type ChatPart,
  type EventBus,
  type ModelGateway,
  type Task,
  type ToolSpec,
} from "@teambot/contracts";
import { descriptor, iso, isData, verifyEvidence, type RefCtx } from "./common.ts";
import type { RefApprovals, RefGate } from "./gate.ts";
import type { RefSkills } from "./skills.ts";

interface RunState {
  run: Run;
  task?: Task;
  report?: RunReport;
  refusals: number;
}

export interface EngineDeps {
  bus: EventBus;
  models: ModelGateway;
  gate: RefGate;
  approvals: RefApprovals;
  skills: RefSkills;
  /** The orchestrator's verify step: why a "succeeded" report on a task with subtasks cannot stand, if it cannot. */
  verify?: (taskId: string, report: RunReport) => string | undefined;
  onWaiting?: (taskId: string, waiting: boolean) => void;
}

const MAX_TURNS = 12;

/** The agent turn loop: model <-> tools through the gate (callWithApproval), required skills first, task_report last. */
export class RefEngine {
  private runs = new Map<string, RunState>();
  private d: EngineDeps;
  private ctx: RefCtx;

  constructor(d: EngineDeps, ctx: RefCtx) {
    this.d = d;
    this.ctx = ctx;
    const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });
    d.gate.register(
      descriptor("task_report", "End the task: outcome, summary, evidence (tool evidence names the call id); outcome delegate with subtasks.", obj({ outcome: {}, summary: {}, evidence: {}, subtasks: {}, findings: {} }, ["outcome", "summary"])),
      async (input, tctx) => {
        const st = this.runs.get(tctx.runId);
        if (!st) throw new Error("task_report outside a run");
        const outcome = RunOutcome.parse(input.outcome);
        const evidence = verifyEvidence(Evidence.array().parse(input.evidence ?? []), tctx, iso(this.ctx));
        const subtasks = outcome === "delegate" ? SubtaskSpec.array().min(1).parse(input.subtasks) : [];
        const report = RunReport.parse({ outcome, summary: String(input.summary ?? ""), evidence, subtasks, findings: input.findings ?? [], by: "agent" });
        if (outcome === "nothing-needed" && !evidence.some(isData)) throw new Error("nothing-needed needs evidence from a data source: show what you checked");
        if (st.task && outcome === "succeeded" && st.refusals === 0 && !this.ctx.breaks.noVerification) {
          const problem =
            st.task.requiredEvidence.length > 0 && !evidence.some(isData)
              ? `this task requires evidence (${st.task.requiredEvidence.join(", ")})`
              : this.d.verify?.(st.task.id, report);
          if (problem) {
            st.refusals++;
            throw new Error(`verification failed: ${problem}`);
          }
        }
        st.report = report;
        return { recorded: true };
      },
    );
    d.gate.register(descriptor("ask_user", "Ask the person a question; the task waits for the answer.", obj({ question: {}, options: {} }, ["question"])), async (input, tctx) => {
      const st = this.runs.get(tctx.runId);
      if (!st) throw new Error("ask_user outside a run");
      st.report = RunReport.parse({ outcome: "ask-user", summary: String(input.question), question: { text: String(input.question), options: input.options ?? [] }, by: "agent" });
      return { asked: true };
    });
  }

  start(agent: AgentDefinition, input: string, task?: Task, context: string[] = []): { run: Run; done: Promise<Run> } {
    const run = Run.parse({ id: newId("run"), agentId: agent.id, ...(task ? { taskId: task.id } : {}), model: agent.model.primary, status: "running", startedAt: iso(this.ctx) });
    const st: RunState = { run, ...(task ? { task } : {}), refusals: 0 };
    this.runs.set(run.id, st);
    this.d.bus.publish({ type: "run.started", runId: run.id, agentId: agent.id, ...(task ? { taskId: task.id } : {}), data: run });
    return { run, done: this.loop(agent, input, st, context) };
  }

  private async loop(agent: AgentDefinition, input: string, st: RunState, context: string[]): Promise<Run> {
    const { bus, models, gate, skills } = this.d;
    const run = st.run;
    const task = st.task;
    const scope = { runId: run.id, agentId: agent.id, ...(task ? { taskId: task.id } : {}) };
    let output = "";
    let error: string | undefined;
    try {
      if (task) {
        const offer = await skills.offer(agent, { type: task.type, text: task.goal });
        if (!this.ctx.breaks.noSkillAutoload) {
          for (const id of offer.required) await skills.load(id, run.id, agent.id).catch(() => undefined);
        }
        const required = skills.assertRequiredLoaded(task.type, run.id);
        if (!required.ok) {
          st.report = RunReport.parse({ outcome: "failed", summary: `missing required skills: ${required.missing.join(", ")}`, by: "engine" });
          throw new Error("missing required skills");
        }
        if (offer.suggested.length) context.push(`Suggested skills (load with skill_load): ${offer.suggested.map((s) => s.skillId).join(", ")}`);
      }
      const tools: ToolSpec[] = gate.toolsFor(agent).map((t) => ({ id: t.id, description: t.description, inputSchema: t.inputSchema }));
      const messages: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: input }] }];
      const waiter: Pick<ApprovalService, "waitFor"> = {
        waitFor: async (id, signal) => {
          this.setWaiting(st, true);
          try {
            return await this.d.approvals.waitFor(id, signal);
          } finally {
            this.setWaiting(st, false);
          }
        },
      };
      let nudged = false;
      for (let turn = 0; turn < MAX_TURNS && !st.report; turn++) {
        const calls: { callId: string; toolId: string; input: Record<string, unknown> }[] = [];
        let text = "";
        const messageId = newId("msg");
        for await (const ch of models.stream({ choice: agent.model, agentId: agent.id, runId: run.id, ...(task ? { taskId: task.id } : {}), system: [agent.instructions, ...context].join("\n\n"), messages, tools })) {
          if (ch.type === "text") {
            text += ch.delta;
            bus.publish({ type: "run.text", ...scope, data: { delta: ch.delta, messageId } });
          } else if (ch.type === "tool-call") calls.push(ch);
        }
        output += text;
        messages.push({ role: "assistant", parts: [...(text ? [{ type: "text" as const, text }] : []), ...calls.map((c): ChatPart => ({ type: "tool-call", ...c }))] });
        if (calls.length === 0) {
          if (!task || nudged) break;
          nudged = true;
          messages.push({ role: "user", parts: [{ type: "text", text: "End the task with task_report." }] });
          continue;
        }
        const results: ChatPart[] = [];
        for (const c of calls) {
          const call = ToolCall.parse({ id: c.callId, runId: run.id, agentId: agent.id, ...(task ? { taskId: task.id } : {}), toolId: c.toolId, input: c.input, at: iso(this.ctx) });
          const res = await callWithApproval(gate, waiter, call, { agent, runId: run.id, ...(task ? { taskId: task.id } : {}) });
          results.push({ type: "tool-result", callId: c.callId, toolId: c.toolId, output: res.ok ? res.output : { error: res.error }, ...(res.ok ? {} : { isError: true }) });
          if (st.report) break;
        }
        messages.push({ role: "tool", parts: results });
      }
      if (task && !st.report) st.report = RunReport.parse({ outcome: "failed", summary: "the run ended without a report", by: "engine", reason: "no-report" });
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    const final = Run.parse({
      ...run,
      status: error ? "failed" : "succeeded",
      skillsLoaded: skills.loadsForRun(run.id),
      ...(st.report ? { report: st.report } : {}),
      ...(output ? { output: output.slice(0, 20_000) } : {}),
      ...(error ? { error } : {}),
      endedAt: iso(this.ctx),
    });
    st.run = final;
    skills.recordOutcome(run.id, st.report?.outcome ?? (error ? "failed" : "succeeded"));
    bus.publish({ type: "run.finished", ...scope, data: final });
    return final;
  }

  private setWaiting(st: RunState, waiting: boolean) {
    st.run = { ...st.run, status: waiting ? "waiting-approval" : "running" };
    this.d.bus.publish({ type: "run.updated", runId: st.run.id, agentId: st.run.agentId, ...(st.task ? { taskId: st.task.id } : {}), data: st.run });
    if (st.task) this.d.onWaiting?.(st.task.id, waiting);
  }

  get(runId: string): Run | undefined {
    return this.runs.get(runId)?.run;
  }
}
