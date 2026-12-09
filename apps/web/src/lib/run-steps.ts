import type { RunReport, RunStatus, TeamBotEvent, ToolCall, ToolResult, Usage } from "@teambot/contracts";

export type RunStep =
  | { kind: "started"; at: string; model: string }
  | { kind: "skill"; at: string; skillId: string; version: string }
  | { kind: "tool"; at: string; call: ToolCall; result?: ToolResult }
  | { kind: "text"; at: string; text: string }
  | { kind: "reasoning"; at: string; text: string }
  | { kind: "status"; at: string; status: RunStatus }
  | { kind: "approval"; at: string; title: string; approvalId: string; status: string }
  | { kind: "decision"; at: string; label: string }
  | { kind: "change"; at: string; resource: string; status: string }
  | { kind: "message"; at: string; text: string }
  | { kind: "finished"; at: string; status: RunStatus; error?: string; report?: RunReport };

/**
 * Folds a run's trace (GET /runs/:id events, in any order) into playback steps. A tool call and its results form one
 * step (a call that waited for approval gets its final result under the same callId); run.updated adds a step only
 * when the status changes (it is also sent for per-step usage snapshots).
 */
export function runSteps(trace: readonly TeamBotEvent[]): { steps: RunStep[]; usage?: Usage } {
  const events = [...trace].sort((a, b) => a.seq - b.seq);
  const steps: RunStep[] = [];
  const tools = new Map<string, Extract<RunStep, { kind: "tool" }>>();
  let usage: Usage | undefined;
  let status: RunStatus | undefined;
  for (const e of events) {
    const last = steps[steps.length - 1];
    switch (e.type) {
      case "run.started":
        status = e.data.status;
        steps.push({ kind: "started", at: e.at, model: e.data.model });
        break;
      case "run.updated":
        usage = e.data.usage;
        if (e.data.status !== status && e.data.status !== "running") steps.push({ kind: "status", at: e.at, status: e.data.status });
        status = e.data.status;
        break;
      case "run.skill.loaded":
        steps.push({ kind: "skill", at: e.at, skillId: e.data.skillId, version: e.data.version });
        break;
      case "run.tool.call": {
        const existing = tools.get(e.data.id);
        if (existing) {
          existing.call = e.data;
          break;
        }
        const step = { kind: "tool" as const, at: e.at, call: e.data };
        tools.set(e.data.id, step);
        steps.push(step);
        break;
      }
      case "run.tool.result": {
        const step = tools.get(e.data.callId);
        if (step) step.result = e.data;
        break;
      }
      case "run.text":
        if (last?.kind === "text") last.text += e.data.delta;
        else steps.push({ kind: "text", at: e.at, text: e.data.delta });
        break;
      case "run.reasoning":
        if (last?.kind === "reasoning") last.text += e.data.delta;
        else steps.push({ kind: "reasoning", at: e.at, text: e.data.delta });
        break;
      case "approval.requested":
      case "approval.resolved":
        steps.push({ kind: "approval", at: e.at, title: e.data.title, approvalId: e.data.id, status: e.data.status });
        break;
      case "decision.proposed":
        steps.push({ kind: "decision", at: e.at, label: e.data.question });
        break;
      case "decision.critiqued":
        steps.push({ kind: "decision", at: e.at, label: e.data.strongestCounterArgument });
        break;
      case "decision.decided":
        steps.push({ kind: "decision", at: e.at, label: e.data.final });
        break;
      case "change.recorded":
      case "change.measured":
        steps.push({ kind: "change", at: e.at, resource: e.data.resource, status: e.data.status });
        break;
      case "message.created":
        if (e.data.role === "agent" && !(last?.kind === "text" && last.text === e.data.text)) steps.push({ kind: "message", at: e.at, text: e.data.text });
        break;
      case "run.usage":
        usage = e.data;
        break;
      case "run.finished": {
        const s: Extract<RunStep, { kind: "finished" }> = { kind: "finished", at: e.at, status: e.data.status };
        if (e.data.error) s.error = e.data.error;
        if (e.data.report) s.report = e.data.report;
        steps.push(s);
        status = e.data.status;
        usage = e.data.usage;
        break;
      }
      default:
        break;
    }
  }
  return usage ? { steps, usage } : { steps };
}
