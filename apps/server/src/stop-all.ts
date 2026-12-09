import type { StopAllResult, TaskStatus } from "@teambot/contracts";
import { createTranslator, type Translate } from "./i18n.ts";
import type { AvailableServices } from "./services.ts";

const OPEN: TaskStatus[] = ["queued", "running", "waiting-approval", "waiting-user", "blocked"];

/**
 * Kill switch (POST /stop-all), in the documented order: halt the gate (running tool calls abort, new ones are
 * refused), stop host control, stop the scheduler with abort, pause open tasks (before the runs, so the orchestrator
 * does not re-plan a stopped run), stop runs, release computers. Best effort per step; one failure never stops the
 * rest. The engine stays up; POST /resume-all lifts the gate and scheduler halt.
 */
export async function stopAll(s: AvailableServices, by: string, opts: { schedulerWaitMs?: number } = {}): Promise<StopAllResult> {
  const t = personText(s);
  const errors: StopAllResult["errors"] = [];
  const fail = (target: string, err: unknown) => errors.push({ target, error: err instanceof Error ? err.message : String(err) });
  const attempt = async (target: string, fn: () => unknown): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (err) {
      fail(target, err);
      return false;
    }
  };
  const listed = <T>(target: string, fn: () => T[]): T[] => {
    try {
      return fn();
    } catch (err) {
      fail(target, err);
      return [];
    }
  };

  const gateHalted = s.toolGate ? await attempt("gate", () => s.toolGate!.stopAll({ reason: "stop-all", by })) : false;
  const hostStopped = s.computer ? await attempt("host", () => s.computer!.stopHost()) : false;
  const schedulerStopped = s.scheduler
    ? await attempt("scheduler", () => withTimeout(s.scheduler!.stop({ abort: true }), opts.schedulerWaitMs ?? 10_000, t("stopAll.slow", { ms: opts.schedulerWaitMs ?? 10_000 })))
    : false;

  const pausedTasks: string[] = [];
  if (s.orchestrator) {
    for (const t of listed("tasks", () => s.orchestrator!.listTasks({ status: OPEN }))) {
      if (await attempt(`task:${t.id}`, () => s.orchestrator!.pause(t.id))) pausedTasks.push(t.id);
    }
  }

  const runIds = new Set<string>();
  if (s.runtime) for (const r of listed("runs", () => s.runtime!.list({ status: ["running", "waiting-approval"] }))) runIds.add(r.id);
  if (s.registry) {
    for (const a of listed("agents", () => s.registry!.list())) {
      const st = listed(`agent:${a.id}`, () => [s.registry!.status(a.id)])[0];
      if (st?.currentRunId) runIds.add(st.currentRunId);
    }
  }
  const stoppedRuns: string[] = [];
  if (s.runtime) for (const id of runIds) if (await attempt(`run:${id}`, () => s.runtime!.stop(id))) stoppedRuns.push(id);

  const releasedComputers: string[] = [];
  if (s.computer) {
    for (const session of listed("computers", () => s.computer!.sessions())) {
      if (session.state === "stopped") continue;
      if (await attempt(`computer:${session.agentId}`, () => s.computer!.release(session.agentId))) releasedComputers.push(session.agentId);
    }
  }

  const result: StopAllResult = { ok: true, gateHalted, hostStopped, schedulerStopped, pausedTasks, stoppedRuns, releasedComputers, errors };
  const counts = { stoppedRuns: stoppedRuns.length, pausedTasks: pausedTasks.length, releasedComputers: releasedComputers.length, errors: errors.length };
  await attempt("audit", () => s.audit?.append(by, "stop-all", undefined, { gateHalted, hostStopped, schedulerStopped, ...counts }));
  await attempt("event", () =>
    s.bus.publish({
      type: "system",
      data: { level: "warn", message: t("stopAll.done", { runs: stoppedRuns.length, tasks: pausedTasks.length, computers: releasedComputers.length }) },
    }),
  );
  return result;
}

/** POST /resume-all: gate and scheduler run again; paused tasks stay paused until resumed one by one. */
export async function resumeAll(s: AvailableServices, by: string): Promise<{ ok: true }> {
  s.toolGate?.resumeAll({ by });
  s.scheduler?.start();
  s.audit?.append(by, "resume-all");
  s.bus.publish({ type: "system", data: { level: "info", message: personText(s)("resumeAll.done") } });
  return { ok: true };
}

/** Texts for the person in Settings.locale (CONTRACT-DECISIONS section 16). */
function personText(s: AvailableServices): Translate {
  let locale: "nl" | "en" = "nl";
  try {
    locale = s.settings?.get().locale ?? "nl";
  } catch {
    // the kill switch never fails over its own message
  }
  return createTranslator(locale);
}

function withTimeout(p: Promise<void>, ms: number, slow: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(slow)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}
