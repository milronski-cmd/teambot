import { z } from "zod";
import type { TaskStatus } from "@teambot/contracts";
import type { AvailableServices } from "./services.ts";

// CONTRACT-PROPOSAL: Api.stopAll = { method: "POST", path: "/stop-all", response: StopAllResult }.
export const StopAllResult = z.object({
  ok: z.literal(true),
  stoppedRuns: z.array(z.string()),
  pausedTasks: z.array(z.string()),
  releasedComputers: z.array(z.string()),
  schedulerStopped: z.boolean(),
  errors: z.array(z.object({ target: z.string(), error: z.string() })),
});
export type StopAllResult = z.infer<typeof StopAllResult>;

const ACTIVE: TaskStatus[] = ["queued", "running", "waiting-approval", "waiting-user", "blocked"];

/**
 * Kill switch: stop every running agent turn, pause (not cancel) open tasks so nothing is lost, stop
 * routines from firing and release agent computers. Best effort per item; one failure never stops the rest.
 * Routines stay stopped until the engine restarts.
 */
export async function stopAll(s: AvailableServices, actor: string): Promise<StopAllResult> {
  const errors: StopAllResult["errors"] = [];
  const attempt = async (target: string, fn: () => unknown) => {
    try {
      await fn();
      return true;
    } catch (err) {
      errors.push({ target, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };

  let schedulerStopped = false;
  if (s.scheduler) schedulerStopped = await attempt("scheduler", () => s.scheduler!.stop());

  const runIds = new Set<string>();
  for (const r of s.events?.activeRuns() ?? []) runIds.add(r.id);
  if (s.registry) {
    for (const a of s.registry.list()) {
      const st = s.registry.status(a.id);
      if (st.currentRunId) runIds.add(st.currentRunId);
    }
  }
  const stoppedRuns: string[] = [];
  if (s.runtime) {
    for (const id of runIds) if (await attempt(`run:${id}`, () => s.runtime!.stop(id))) stoppedRuns.push(id);
  }

  const pausedTasks: string[] = [];
  if (s.orchestrator) {
    for (const t of s.orchestrator.listTasks({ status: ACTIVE })) {
      if (await attempt(`task:${t.id}`, () => s.orchestrator!.pause(t.id))) pausedTasks.push(t.id);
    }
  }

  const releasedComputers: string[] = [];
  if (s.computer) {
    for (const session of s.computer.sessions()) {
      if (session.state === "stopped") continue;
      if (await attempt(`computer:${session.agentId}`, () => s.computer!.release(session.agentId))) releasedComputers.push(session.agentId);
    }
  }

  const result: StopAllResult = { ok: true, stoppedRuns, pausedTasks, releasedComputers, schedulerStopped, errors };
  s.audit?.append(actor, "stop-all", undefined, { stoppedRuns: stoppedRuns.length, pausedTasks: pausedTasks.length, releasedComputers: releasedComputers.length, errors: errors.length });
  s.bus.publish({
    type: "system",
    data: { level: "warn", message: `stop-all by ${actor}: ${stoppedRuns.length} runs stopped, ${pausedTasks.length} tasks paused, ${releasedComputers.length} computers released` },
  });
  return result;
}
