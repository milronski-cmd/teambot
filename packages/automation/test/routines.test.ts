import { describe, expect, it } from "vitest";
import type { TeamBotEvent } from "@teambot/contracts";
import { createDryRunWakeTimer, ROUTINE_JOB_KIND } from "../src/index.ts";
import { makeEnv, routine } from "./helpers.ts";

describe("routines: time triggers", () => {
  it("fires a cron routine in its timezone and advances nextRunAt", async () => {
    const { scheduler, clock, bus } = makeEnv();
    const fired: TeamBotEvent[] = [];
    bus.subscribe((e) => fired.push(e), (e) => e.type === "routine.fired");
    const r = scheduler.upsertRoutine(routine({}));
    expect(r.nextRunAt).toBe("2026-12-08T07:00:00.000Z");

    await scheduler.tick();
    expect(scheduler.jobs({ routineId: r.id })).toHaveLength(0);

    clock.set("2026-12-08T07:00:00.400Z");
    await scheduler.tick();
    const jobs = scheduler.jobs({ routineId: r.id });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ queue: "agent:agt_seo", kind: ROUTINE_JOB_KIND, agentId: "agt_seo" });
    expect(jobs[0]!.payload).toMatchObject({ routineId: r.id, scheduledFor: "2026-12-08T07:00:00.000Z", trigger: "cron" });
    expect(jobs[0]!.payload.catchUp).toBeUndefined();
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ agentId: "agt_seo", data: { routineId: r.id, jobId: jobs[0]!.id } });

    const after = scheduler.routines()[0]!;
    expect(after.nextRunAt).toBe("2026-12-09T07:00:00.000Z");
    expect(after.lastRunAt).toBe("2026-12-08T07:00:00.400Z");

    await scheduler.tick();
    expect(scheduler.jobs({ routineId: r.id })).toHaveLength(1);
  });

  it("keeps nextRunAt when a routine is saved again with the same trigger", () => {
    const { scheduler, clock } = makeEnv();
    scheduler.upsertRoutine(routine({}));
    clock.advance(30 * 60_000);
    const again = scheduler.upsertRoutine(routine({ name: "Renamed" }));
    expect(again.nextRunAt).toBe("2026-12-08T07:00:00.000Z");
    const changed = scheduler.upsertRoutine(routine({ trigger: { kind: "cron", expr: "30 9 * * *", tz: "UTC" } }));
    expect(changed.nextRunAt).toBe("2026-12-08T09:30:00.000Z");
  });

  it("rejects invalid triggers", () => {
    const { scheduler } = makeEnv();
    expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "cron", expr: "not a cron" } }))).toThrow();
    expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "cron", expr: "*/5 * * * * *" } }))).toThrow();
    expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "feed", url: "file:///etc/passwd" } }))).toThrow();
  });

  it("runs interval and once routines", async () => {
    const { scheduler, clock } = makeEnv();
    const every = scheduler.upsertRoutine(routine({ id: "rtn_int", trigger: { kind: "interval", everyMinutes: 30 } }));
    const once = scheduler.upsertRoutine(routine({ id: "rtn_once", trigger: { kind: "once", at: "2026-12-08T06:45:00.000Z" } }));
    expect(every.nextRunAt).toBe("2026-12-08T06:30:00.000Z");
    clock.set("2026-12-08T06:30:00.000Z");
    await scheduler.tick();
    clock.set("2026-12-08T06:45:00.000Z");
    await scheduler.tick();
    clock.set("2026-12-08T07:00:00.000Z");
    await scheduler.tick();
    clock.set("2026-12-08T09:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_int" })).toHaveLength(3);
    expect(scheduler.jobs({ routineId: "rtn_once" })).toHaveLength(1);
    const after = scheduler.routines().find((r) => r.id === "rtn_once")!;
    expect(after.nextRunAt).toBeUndefined();
    expect(scheduler.routines().find((r) => r.id === "rtn_int")!.nextRunAt).toBe("2026-12-08T09:30:00.000Z");
  });

  it("does not schedule a 'once' routine whose time is long past", () => {
    const { scheduler } = makeEnv();
    const r = scheduler.upsertRoutine(routine({ trigger: { kind: "once", at: "2026-12-01T00:00:00.000Z" } }));
    expect(r.nextRunAt).toBeUndefined();
  });

  it("uses the goal's review cron for goal-check routines", async () => {
    const { scheduler, clock } = makeEnv({
      deps: { goals: { get: (id: string) => (id === "gol_traffic" ? ({ reviewCron: "0 9 * * 2" } as never) : undefined) } },
    });
    const r = scheduler.upsertRoutine(routine({ trigger: { kind: "goal-check", goalId: "gol_traffic" } }));
    expect(r.nextRunAt).toBe("2026-12-08T08:00:00.000Z");
    clock.set("2026-12-08T08:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: r.id })[0]!.payload.goalId).toBe("gol_traffic");
  });
});

describe("routines: catch-up after downtime", () => {
  const downtime = async (catchUp: "skip" | "run-once" | "run-all", wakeAt: string) => {
    const env = makeEnv();
    env.scheduler.upsertRoutine(routine({ catchUp }));
    env.clock.set(wakeAt);
    await env.scheduler.tick();
    return { ...env, jobs: env.scheduler.jobs({ routineId: "rtn_daily" }).reverse() };
  };

  it("skip: runs nothing for missed slots and writes one summary line", async () => {
    const { jobs, scheduler } = await downtime("skip", "2026-12-11T07:30:00.000Z");
    expect(jobs).toHaveLength(0);
    const lines = scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "missed", routineId: "rtn_daily", data: { count: 4, policy: "skip" } });
    expect(scheduler.routines()[0]!.nextRunAt).toBe("2026-12-12T07:00:00.000Z");
  });

  it("skip: still runs the slot that is due right now", async () => {
    const { jobs } = await downtime("skip", "2026-12-11T07:02:00.000Z");
    expect(jobs.map((j) => j.payload.scheduledFor)).toEqual(["2026-12-11T07:00:00.000Z"]);
  });

  it("run-once: one late run that knows how many were missed", async () => {
    const { jobs, scheduler } = await downtime("run-once", "2026-12-11T07:30:00.000Z");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ scheduledFor: "2026-12-11T07:00:00.000Z", catchUp: { missed: 3 }, late: true });
    const lines = scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(lines[0]).toMatchObject({ kind: "missed", data: { count: 3 } });
  });

  it("run-all: one run per missed slot, oldest first", async () => {
    const { jobs } = await downtime("run-all", "2026-12-11T07:30:00.000Z");
    expect(jobs.map((j) => j.payload.scheduledFor)).toEqual([
      "2026-12-08T07:00:00.000Z",
      "2026-12-09T07:00:00.000Z",
      "2026-12-10T07:00:00.000Z",
      "2026-12-11T07:00:00.000Z",
    ]);
  });

  it("a disabled routine does not catch up when it is enabled again", async () => {
    const { scheduler, clock } = makeEnv();
    scheduler.upsertRoutine(routine({ enabled: false }));
    clock.set("2026-12-11T07:30:00.000Z");
    await scheduler.tick();
    const r = scheduler.upsertRoutine(routine({ enabled: true }));
    expect(r.nextRunAt).toBe("2026-12-12T07:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: r.id })).toHaveLength(0);
  });
});

describe("routines: calendar, pause, wake timers", () => {
  it("lists upcoming runs for the calendar", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({}));
    scheduler.upsertRoutine(routine({ id: "rtn_int", trigger: { kind: "interval", everyMinutes: 720 } }));
    scheduler.upsertRoutine(routine({ id: "rtn_hook", trigger: { kind: "webhook", path: "deploy" } }));
    scheduler.upsertRoutine(routine({ id: "rtn_off", enabled: false }));
    const cal = scheduler.calendar("2026-12-08T00:00:00.000Z", "2026-12-09T23:59:59.000Z");
    expect(cal).toEqual([
      { routineId: "rtn_daily", at: "2026-12-08T07:00:00.000Z" },
      { routineId: "rtn_int", at: "2026-12-08T18:00:00.000Z" },
      { routineId: "rtn_int", at: "2026-12-09T06:00:00.000Z" },
      { routineId: "rtn_daily", at: "2026-12-09T07:00:00.000Z" },
      { routineId: "rtn_int", at: "2026-12-09T18:00:00.000Z" },
    ]);
  });

  it("skips runs while the agent is paused, with one summary line", async () => {
    const { scheduler, clock } = makeEnv();
    scheduler.upsertRoutine(routine({}));
    scheduler.pause({ agentId: "agt_seo" });
    clock.set("2026-12-08T07:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_daily" })).toHaveLength(0);
    expect(scheduler.summary("2026-12-08T00:00:00.000Z", "2026-12-09T00:00:00.000Z")[0]).toMatchObject({ kind: "skipped-paused" });
    expect(scheduler.routines()[0]!.nextRunAt).toBe("2026-12-09T07:00:00.000Z");
  });

  it("keeps one wake timer for the next routine with wakePc", async () => {
    const wake = createDryRunWakeTimer();
    const { scheduler, clock } = makeEnv({ deps: { wakeTimer: wake }, options: { wakeLeadMs: 120_000 } });
    scheduler.upsertRoutine(routine({ id: "rtn_nowake" }));
    await Promise.resolve();
    expect(wake.calls).toEqual([{ op: "clear" }]);
    scheduler.upsertRoutine(routine({ id: "rtn_wake", wakePc: true, trigger: { kind: "cron", expr: "30 5 * * *", tz: "Europe/Amsterdam" } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(wake.current?.toISOString()).toBe("2026-12-09T04:28:00.000Z");

    clock.set("2026-12-09T04:30:00.000Z");
    await scheduler.tick();
    await new Promise((r) => setTimeout(r, 0));
    expect(wake.current?.toISOString()).toBe("2026-12-10T04:28:00.000Z");

    scheduler.removeRoutine("rtn_wake");
    await new Promise((r) => setTimeout(r, 0));
    expect(wake.current).toBeUndefined();
    expect(wake.calls.at(-1)).toEqual({ op: "clear" });
  });

  it("runRoutineNow enqueues a manual run", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({}));
    const job = scheduler.runRoutineNow("rtn_daily");
    expect(job.payload).toMatchObject({ manual: true, routineId: "rtn_daily" });
    expect(() => scheduler.runRoutineNow("rtn_missing")).toThrow();
  });

  it("removing a routine cancels its queued runs", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({}));
    const job = scheduler.runRoutineNow("rtn_daily");
    scheduler.removeRoutine("rtn_daily");
    expect(scheduler.getJob(job.id)!.status).toBe("cancelled");
    expect(scheduler.routines()).toHaveLength(0);
  });
});

describe("routines: event triggers", () => {
  it("webhook: fires matching routines, dedupes deliveries, refuses huge bodies", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({ id: "rtn_hook", trigger: { kind: "webhook", path: "/github/push/" } }));
    expect(scheduler.handleWebhook("unknown", {})).toEqual({ matched: 0, jobIds: [] });
    const res = scheduler.handleWebhook("github/push", { ref: "main" }, { deliveryId: "d1" });
    expect(res.matched).toBe(1);
    expect(scheduler.getJob(res.jobIds[0]!)!.payload).toMatchObject({ event: { path: "github/push", body: { ref: "main" } }, eventSource: "webhook:github/push" });
    expect(scheduler.handleWebhook("/github/push", { ref: "main" }, { deliveryId: "d1" })).toMatchObject({ duplicate: true, jobIds: [] });
    expect(scheduler.handleWebhook("github/push", { blob: "x".repeat(300_000) })).toMatchObject({ error: "too-large" });
  });

  it("app-event: a signal app:<source>:<event> fires the routine", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({ id: "rtn_app", trigger: { kind: "app-event", source: "gmail", event: "new-mail" } }));
    expect(scheduler.emitAppEvent("gmail", "other", {})).toBe(0);
    expect(scheduler.signal("app:gmail:new-mail", { subject: "Offerte" })).toBe(1);
    const jobs = scheduler.jobs({ routineId: "rtn_app" });
    expect(jobs[0]!.payload).toMatchObject({ event: { subject: "Offerte" }, eventSource: "app:gmail:new-mail" });
  });
});

describe("routines: quiet results", () => {
  const setup = (quietWhenNothing = true) => {
    const env = makeEnv();
    env.scheduler.upsertRoutine(routine({ quietWhenNothing }));
    return env;
  };

  it("a run that finds nothing sends no notification, only a summary line", async () => {
    const { scheduler, notifications } = setup();
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => ({ nothing: true, summary: "No ranking changes." }));
    scheduler.runRoutineNow("rtn_daily");
    await scheduler.tick();
    expect(notifications).toHaveLength(0);
    const lines = scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(lines).toEqual([expect.objectContaining({ kind: "nothing", routineId: "rtn_daily", data: expect.objectContaining({ summary: "No ranking changes." }) })]);
  });

  it("a non-quiet routine reports 'nothing' as a low-priority info notification", async () => {
    const { scheduler, notifications } = setup(false);
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => ({ nothing: true }));
    scheduler.runRoutineNow("rtn_daily");
    await scheduler.tick();
    expect(notifications).toEqual([expect.objectContaining({ reason: "info", priority: "low", title: "Daily check" })]);
  });

  it("a run with a result notifies; needsYou makes it a push", async () => {
    const { scheduler, notifications } = setup();
    let n = 0;
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => (n++ === 0 ? { summary: "3 pages dropped" } : { summary: "Pick a domain", needsYou: true }));
    scheduler.runRoutineNow("rtn_daily");
    await scheduler.tick();
    scheduler.runRoutineNow("rtn_daily");
    await scheduler.tick();
    expect(notifications).toEqual([
      expect.objectContaining({ body: "3 pages dropped", reason: "info", priority: "normal" }),
      expect.objectContaining({ body: "Pick a domain", reason: "needs-you", priority: "high" }),
    ]);
  });

  it("a failed routine notifies once per distinct error", async () => {
    const { scheduler, notifications, clock } = setup();
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => {
      throw new Error("provider unavailable");
    });
    for (let i = 0; i < 2; i++) {
      scheduler.runRoutineNow("rtn_daily");
      await scheduler.tick();
      clock.advance(1000);
      await scheduler.tick();
    }
    expect(scheduler.jobs({ routineId: "rtn_daily", status: ["failed"] })).toHaveLength(2);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ reason: "needs-you", title: "Routine failed: Daily check" });
  });
});

describe("routines: a broken routine is isolated", () => {
  it("a goal whose review cron stops parsing is reported once and does not block other work", async () => {
    let reviewCron = "0 9 * * 2";
    const { scheduler, clock, bus } = makeEnv({ deps: { goals: { get: () => ({ reviewCron }) as never } } });
    const system: string[] = [];
    bus.subscribe((e) => system.push(e.type === "system" ? e.data.message : ""), (e) => e.type === "system");
    scheduler.upsertRoutine(routine({ id: "rtn_goal", trigger: { kind: "goal-check", goalId: "gol_x" } }));
    scheduler.upsertRoutine(routine({ id: "rtn_daily" }));
    reviewCron = "not a cron";
    scheduler.registerHandler("w", async () => "ok");
    const job = scheduler.enqueue("system", "w", {});
    clock.set("2026-12-08T08:00:00.000Z");
    await scheduler.tick();
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("succeeded");
    expect(scheduler.jobs({ routineId: "rtn_daily" })).toHaveLength(1);
    expect(system.filter((m) => m.includes("rtn_goal"))).toHaveLength(1);
    expect(scheduler.calendar("2026-12-08T00:00:00.000Z", "2026-12-10T00:00:00.000Z").map((c) => c.routineId)).toEqual(["rtn_daily"]);
  });

  it("rejects a cron routine with an unknown timezone", () => {
    const { scheduler } = makeEnv();
    expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "cron", expr: "0 8 * * *", tz: "Mars/Olympus" } }))).toThrow();
  });
});
