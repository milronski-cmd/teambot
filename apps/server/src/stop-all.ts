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
export async function stopAll(s: AvailableServices, actor: string, schedulerWaitMs = 10_000): Promise<StopAllResult> {
  const errors: StopAllResult["errors"] = [];
  const fail = (target: string, err: unknown) => errors.push({ target, error: err instanceof Error ? err.message : String(err) });
  const attempt = async (target: string, fn: () => unknown) => {
    try {
      await fn();
      return true;
    } catch (err) {
      fail(target, err);
      return false;
    }
  };
  /** Listing what to stop may fail too; that must not keep the rest from stopping. */
  const listed = <T>(target: string, fn: () => T[]): T[] => {
    try {
      return fn();
    } catch (err) {
      fail(target, err);
      return [];
    }
  };

  // Not awaited here: a graceful Scheduler.stop() may wait for in-flight jobs, which are the runs stopped below.
  const schedulerStopping = s.scheduler ? attempt("scheduler", () => withTimeout(s.scheduler!.stop(), schedulerWaitMs)) : Promise.resolve(false);

  const runIds = new Set<string>();
  for (const r of listed("runs", () => s.events?.activeRuns() ?? [])) runIds.add(r.id);
  if (s.registry) {
    for (const a of listed("agents", () => s.registry!.list())) {
      const st = listed(`agent:${a.id}`, () => [s.registry!.status(a.id)])[0];
      if (st?.currentRunId) runIds.add(st.currentRunId);
    }
  }
  const stoppedRuns: string[] = [];
  if (s.runtime) {
    for (const id of runIds) if (await attempt(`run:${id}`, () => s.runtime!.stop(id))) stoppedRuns.push(id);
  }

  const pausedTasks: string[] = [];
  if (s.orchestrator) {
    for (const t of listed("tasks", () => s.orchestrator!.listTasks({ status: ACTIVE }))) {
      if (await attempt(`task:${t.id}`, () => s.orchestrator!.pause(t.id))) pausedTasks.push(t.id);
    }
  }

  const releasedComputers: string[] = [];
  if (s.computer) {
    for (const session of listed("computers", () => s.computer!.sessions())) {
      if (session.state === "stopped") continue;
      if (await attempt(`computer:${session.agentId}`, () => s.computer!.release(session.agentId))) releasedComputers.push(session.agentId);
    }
  }

  const schedulerStopped = await schedulerStopping;
  const result: StopAllResult = { ok: true, stoppedRuns, pausedTasks, releasedComputers, schedulerStopped, errors };
  const counts = { stoppedRuns: stoppedRuns.length, pausedTasks: pausedTasks.length, releasedComputers: releasedComputers.length, errors: errors.length };
  await attempt("audit", () => s.audit?.append(actor, "stop-all", undefined, counts));
  await attempt("event", () =>
    s.bus.publish({
      type: "system",
      data: { level: "warn", message: `stop-all by ${actor}: ${stoppedRuns.length} runs stopped, ${pausedTasks.length} tasks paused, ${releasedComputers.length} computers released` },
    }),
  );
  return result;
}

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still stopping after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
