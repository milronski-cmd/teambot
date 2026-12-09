import {
  actor,
  callValue,
  describeWith,
  nowIso,
  PLATFORM_TOOLS,
  ServiceError,
  ToolFailure,
  type AgentDefinition,
  type AgentRegistry,
  type AgentRuntime,
  type Assignment,
  type Clock,
  type PlatformToolId,
  type Provenance,
  type Task,
  type ToolCallDescriber,
  type ToolDescriptor,
  type ToolEntry,
  type ToolHandler,
} from "@teambot/contracts";
import { z } from "zod";
import type { GoalServiceImpl } from "./goals.ts";
import type { Prompts } from "./prompts.ts";
import { jsonSchemaOf } from "./schemas.ts";
import type { TaskStore } from "./task-store.ts";

export type ClaimResult = { ok: true } | { ok: false; resource: string; heldByTaskId: string; heldByAgentId: string };

export interface AgentToolDeps {
  registry: AgentRegistry;
  runtime: Pick<AgentRuntime, "get">;
  goals: GoalServiceImpl;
  store: TaskStore;
  prompts: () => Prompts;
  now: Clock;
  submit(a: Assignment, from: string, opts?: { createdInRun?: string; proposedDoneWhen?: string[] }): Promise<Task>;
  claim(taskId: string, resources: string[]): ClaimResult;
  /** mayContact and team access allow `from` to hand work to `to`. */
  mayHandWork(from: AgentDefinition, to: AgentDefinition): boolean;
  isAncestor(ancestorId: string, task: Task): boolean;
}

const TaskCreateInput = z.object({
  text: z.string().min(1),
  toAgent: z.string().optional(),
  doneWhen: z.array(z.string()).optional(),
  priority: z.enum(["low", "normal", "high", "important"]).optional(),
});
const TaskStatusInput = z.object({ taskId: z.string().min(3) });
const ClaimInput = z.object({ resources: z.array(z.string().min(3)).min(1).max(10) });
const KpiRecordInput = z.object({
  goalId: z.string().min(3),
  /** KPI id or name. */
  kpi: z.string().min(1),
  value: z.number().finite(),
  /** Id of the tool call that measured the value. */
  callId: z.string().min(3).optional(),
});

/** task_create, task_status, resource_claim and kpi_record (owner: orchestrator, see PLATFORM_TOOLS). */
export function createAgentTools(d: AgentToolDeps): ToolEntry[] {
  const descriptor = (id: PlatformToolId, prompt: Parameters<Prompts["get"]>[0], schema: z.ZodType): ToolDescriptor => ({
    id,
    name: id,
    description: d.prompts().get(prompt),
    inputSchema: jsonSchemaOf(schema),
    capabilities: [],
    action: PLATFORM_TOOLS[id].action,
    source: "core",
    requiresChangeProposal: false,
    deferred: false,
  });

  const taskCreate: ToolHandler = async (input, ctx) => {
    const a = TaskCreateInput.parse(input);
    if (ctx.taskId) throw new ServiceError("use-delegate", 409, 'inside a task, hand work to colleagues with outcome "delegate" in task_report');
    const target = a.toAgent ? d.registry.get(a.toAgent) : ctx.agent;
    if (!target || !target.enabled) throw new ServiceError("agent-not-found", 404, `unknown or disabled agent "${a.toAgent ?? ""}"`);
    if (target.id !== ctx.agent.id && !d.mayHandWork(ctx.agent, target)) throw new ServiceError("forbidden", 403, `you may not hand work to "${target.slug}"`);
    const threadId = d.runtime.get(ctx.runId)?.threadId;
    const task = await d.submit(
      {
        text: a.text,
        toAgentId: target.id,
        ...(a.priority ? { priority: a.priority } : {}),
        ...(threadId ? { threadId } : {}),
        attachments: [],
      },
      ctx.agent.id,
      { createdInRun: ctx.runId, ...(a.doneWhen?.length ? { proposedDoneWhen: a.doneWhen } : {}) },
    );
    return { taskId: task.id, owner: target.slug, title: task.title, doneWhen: task.doneWhen };
  };

  const taskStatus: ToolHandler = async (input, ctx) => {
    const { taskId } = TaskStatusInput.parse(input);
    const task = d.store.get(taskId);
    const visible =
      task &&
      (ctx.agent.isChiefOfStaff || task.ownerAgentId === ctx.agent.id || task.createdBy === ctx.agent.id || (ctx.taskId !== undefined && d.isAncestor(ctx.taskId, task)));
    if (!task || !visible) throw new ServiceError("task-not-found", 404, `no visible task ${taskId}`);
    const brief = (x: Task) => ({ id: x.id, title: x.title, owner: d.registry.get(x.ownerAgentId)?.slug ?? x.ownerAgentId, status: x.status, step: x.step, result: x.result });
    return { ...brief(task), doneWhen: task.doneWhen, subtasks: d.store.children(taskId).map(brief) };
  };

  const resourceClaim: ToolHandler = async (input, ctx) => {
    const { resources } = ClaimInput.parse(input);
    if (!ctx.taskId) throw new ServiceError("no-task", 409, "resources can only be claimed for a task");
    const res = d.claim(ctx.taskId, resources);
    if (res.ok) return { ok: true, claimed: resources };
    const holder = d.store.get(res.heldByTaskId);
    const heldBy = d.registry.get(res.heldByAgentId)?.slug ?? res.heldByAgentId;
    throw new ToolFailure(`${res.resource} is claimed by ${heldBy}`, {
      ok: false,
      resource: res.resource,
      heldBy,
      task: holder?.title,
      advice: "wait for that task or coordinate through the chief of staff; do not change this resource now",
    });
  };

  const kpiRecord: ToolHandler = async (input, ctx) => {
    const a = KpiRecordInput.parse(input);
    const goal = d.goals.get(a.goalId);
    if (!goal) throw new ServiceError("goal-not-found", 404, `unknown goal ${a.goalId}`);
    const task = ctx.taskId ? d.store.get(ctx.taskId) : undefined;
    const allowed =
      ctx.agent.isChiefOfStaff ||
      goal.ownerAgentId === ctx.agent.id ||
      task?.goalId === goal.id ||
      (goal.teamId !== undefined && goal.teamId === ctx.agent.teamId);
    if (!allowed) throw new ServiceError("forbidden", 403, `you may not record measurements for goal ${goal.id}`);
    const kpi = goal.kpis.find((k) => k.id === a.kpi) ?? goal.kpis.find((k) => k.name.toLowerCase() === a.kpi.toLowerCase());
    if (!kpi) throw new ServiceError("kpi-not-found", 404, `goal ${goal.id} has no KPI "${a.kpi}"; KPIs: ${goal.kpis.map((k) => `${k.id} (${k.name})`).join(", ") || "-"}`);
    // Provenance rule: tool evidence counts only for a recorded, successful call of this run or task; it takes the
    // call's time. Anything else is the agent's own claim.
    const call = a.callId ? ctx.lookupCall(a.callId) : undefined;
    const source: Provenance =
      call && call.ok
        ? { kind: "tool", ref: call.id, title: call.toolId, at: call.at }
        : { kind: "agent", ref: actor.agent(ctx.agent.id), at: nowIso(d.now) };
    d.goals.recordReading({ goalId: goal.id, kpiId: kpi.id, value: a.value, at: source.at, source });
    return {
      recorded: true,
      verified: source.kind === "tool",
      kpi: kpi.name,
      value: a.value,
      target: kpi.target,
      at: source.at,
      ...(a.callId && source.kind !== "tool" ? { note: `call ${a.callId} is not a successful call of this run or task; stored as your own unverified claim` } : {}),
    };
  };

  // Approval-card phrases (ToolCallDescriber): what the call will do, in the person's language.
  const describeTaskCreate: ToolCallDescriber = (input, locale) => {
    const text = callValue(input.text);
    if (!text) return undefined;
    const to = typeof input.toAgent === "string" ? d.registry.get(input.toAgent)?.name ?? input.toAgent : undefined;
    if (locale === "en") return to ? `give ${to} a task: “${text}”` : `create a task: “${text}”`;
    return to ? `${to} een taak geven: “${text}”` : `een taak maken: “${text}”`;
  };
  return [
    { descriptor: descriptor("task_create", "tool-task-create", TaskCreateInput), handler: taskCreate, describeCall: describeTaskCreate },
    {
      descriptor: descriptor("task_status", "tool-task-status", TaskStatusInput),
      handler: taskStatus,
      describeCall: describeWith({ nl: "de stand van taak {taskId} bekijken", en: "check the status of task {taskId}" }),
    },
    {
      descriptor: descriptor("resource_claim", "tool-resource-claim", ClaimInput),
      handler: resourceClaim,
      describeCall: describeWith({ nl: "{resources} reserveren", en: "claim {resources}" }),
    },
    {
      descriptor: descriptor("kpi_record", "tool-kpi-record", KpiRecordInput),
      handler: kpiRecord,
      describeCall: describeWith({ nl: "de meting {value} vastleggen voor KPI {kpi}", en: "record the reading {value} for KPI {kpi}" }),
    },
  ];
}
