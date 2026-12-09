import type { z } from "zod";
import { describeWith, PLATFORM_TOOLS, RunReport, SubtaskSpec, type ToolCallDescriber, type ToolContext, type ToolDescriptor, type ToolEntry, type ToolHandler } from "@teambot/contracts";
import type { ToolDoc } from "./prompts.ts";
import { AskUserInput, jsonSchemaFor, parseInput, TaskReportInput, toEvidence } from "./schemas.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";

/** The platform tools the engine owns (PLATFORM_TOOLS owner "engine"). */
export const ENGINE_TOOL_IDS = ["task_report", "ask_user"] as const satisfies readonly (keyof typeof PLATFORM_TOOLS)[];
type EngineToolId = (typeof ENGINE_TOOL_IDS)[number];

interface EngineTool {
  id: EngineToolId;
  schema: z.ZodType;
  handler: (st: ActiveRun, input: unknown, tctx: ToolContext) => Promise<unknown>;
}

/** Outcomes that claim the work is done; they must carry the evidence the task asks for. */
const RESULT_OUTCOMES = new Set(["succeeded", "partially", "nothing-needed"]);

/**
 * task_report and ask_user end the turn of the run they are called in (native loop or, through TeamBot's MCP
 * server, a CLI agent). Registered by the engine with action "internal" (they change only TeamBot's own state).
 */
/** Approval-card phrases (ToolCallDescriber): what the call will do, in the person's language. */
const DESCRIBE: Record<EngineToolId, ToolCallDescriber> = {
  task_report: describeWith({ nl: "verslag doen van de taak: “{summary}”", en: "report on the task: “{summary}”" }),
  ask_user: describeWith({ nl: "je iets vragen: “{question}”", en: "ask you: “{question}”" }),
};

export function engineTools(ctx: EngineCtx, docs: Map<string, ToolDoc>): ToolEntry[] {
  const tools: EngineTool[] = [
    {
      id: "task_report",
      schema: TaskReportInput,
      handler: async (st, raw, tctx) => {
        const r = parseInput(TaskReportInput, raw, "task_report");
        if (st.run.report?.by === "agent") throw new Error("This run already ended with a report or a question; do not report again.");
        const now = ctx.nowIso();
        const evidence = (r.evidence ?? []).map((e) => toEvidence(e, (id) => tctx.lookupCall(id), now));
        if (r.outcome === "nothing-needed" && evidence.length === 0) {
          throw new Error('Outcome "nothing-needed" needs evidence that shows nothing should change. Add at least one evidence item.');
        }
        const required = st.task?.requiredEvidence ?? [];
        if (RESULT_OUTCOMES.has(r.outcome) && evidence.length < required.length && !st.evidenceRefused) {
          st.evidenceRefused = true;
          throw new Error(
            `This task requires ${required.length} piece(s) of evidence and the report has ${evidence.length}. Add an evidence item for each:\n${required.map((x) => `- ${x}`).join("\n")}`,
          );
        }
        const subtasks = r.subtasks ?? [];
        if (r.outcome === "delegate") {
          if (!subtasks.length) throw new Error('Outcome "delegate" needs at least one subtask (agent, title, goal).');
          const allowed = st.agent.access.mayContact.agents;
          for (const s of subtasks) {
            if (s.agent === st.agent.id || s.agent === st.agent.slug) throw new Error("An agent cannot delegate to itself; do that work in this run.");
            if (!allowed.includes("*") && !allowed.includes(s.agent)) throw new Error(`This agent may not hand work to ${s.agent}.`);
          }
        } else if (subtasks.length) {
          throw new Error('Subtasks are only used with outcome "delegate".');
        }
        st.run.report = RunReport.parse({
          outcome: r.outcome,
          summary: r.summary,
          evidence,
          findings: r.findings ?? [],
          plan: r.plan ?? [],
          subtasks: subtasks.map((s) => SubtaskSpec.parse(s)),
          followUps: r.followUps ?? [],
          by: "agent",
        });
        st.end ??= { status: "succeeded" };
        return { recorded: true, outcome: r.outcome };
      },
    },
    {
      id: "ask_user",
      schema: AskUserInput,
      handler: async (st, raw) => {
        const q = parseInput(AskUserInput, raw, "ask_user");
        if (!st.agent.access.mayContact.user) throw new Error("This agent may not contact the user.");
        if (st.run.report?.by === "agent") throw new Error("This run already ended with a report or a question.");
        const options = q.options ?? [];
        st.finish("paused", {
          report: RunReport.parse({ outcome: "ask-user", summary: q.question, question: { text: q.question, options }, by: "agent" }),
        });
        return { asked: true, note: "The question was handed to the user. This turn ends here; you continue when they answer." };
      },
    },
  ];

  return tools.map((t) => {
    const doc = docs.get(t.id);
    const descriptor: ToolDescriptor = {
      id: t.id,
      name: t.id,
      description: doc?.description ?? "",
      inputSchema: jsonSchemaFor(t.schema, doc),
      capabilities: [],
      action: PLATFORM_TOOLS[t.id].action,
      source: "core",
      requiresChangeProposal: false,
      deferred: false,
    };
    const handler: ToolHandler = (input, tctx) => t.handler(ctx.activeRun(tctx.runId, tctx.agent.id), input, tctx);
    return { descriptor, handler, describeCall: DESCRIBE[t.id] };
  });
}
