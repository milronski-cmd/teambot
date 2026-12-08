import { TeamBotEvent, type ToolCall, type ToolResult, type Usage } from "@teambot/contracts";

export type RunStep =
  | { kind: "started"; at: string; model: string }
  | { kind: "skill"; at: string; skillId: string; version: string }
  | { kind: "tool"; at: string; call: ToolCall; result?: ToolResult }
  | { kind: "text"; at: string; text: string }
  | { kind: "reasoning"; at: string; text: string }
  | { kind: "approval"; at: string; title: string; approvalId: string; status: string }
  | { kind: "decision"; at: string; label: string }
  | { kind: "change"; at: string; resource: string; status: string }
  | { kind: "message"; at: string; text: string }
  | { kind: "finished"; at: string; status: string; error?: string };

// CONTRACT-PROPOSAL: GET /runs/:id returns `events: unknown[]`; proposed as `TeamBotEvent[]`. Until then the events are
// parsed here and invalid ones are skipped.
/** Folds a run's events into playback steps (a tool call and its result form one step). */
export function runSteps(rawEvents: unknown[]): { steps: RunStep[]; usage?: Usage } {
  const events = rawEvents
    .map((e) => TeamBotEvent.safeParse(e))
    .filter((p) => p.success)
    .map((p) => p.data)
    .sort((a, b) => a.seq - b.seq);
  const steps: RunStep[] = [];
  const tools = new Map<string, Extract<RunStep, { kind: "tool" }>>();
  let usage: Usage | undefined;
  for (const e of events) {
    const last = steps[steps.length - 1];
    switch (e.type) {
      case "run.started":
        steps.push({ kind: "started", at: e.at, model: e.data.model });
        break;
      case "run.skill.loaded":
        steps.push({ kind: "skill", at: e.at, skillId: e.data.skillId, version: e.data.version });
        break;
      case "run.tool.call": {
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
        steps.push({ kind: "change", at: e.at, resource: e.data.resource, status: e.data.status });
        break;
      case "message.created":
        if (e.data.role === "agent" && !(last?.kind === "text" && last.text === e.data.text)) steps.push({ kind: "message", at: e.at, text: e.data.text });
        break;
      case "run.usage":
        usage = e.data;
        break;
      case "run.finished": {
        const s: RunStep = { kind: "finished", at: e.at, status: e.data.status };
        if (e.data.error) s.error = e.data.error;
        steps.push(s);
        usage = e.data.usage;
        break;
      }
      default:
        break;
    }
  }
  return usage ? { steps, usage } : { steps };
}
