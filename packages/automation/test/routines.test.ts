import { describe, expect, it } from "vitest";
import { Routine, systemRoutineId, type TeamBotEvent } from "@teambot/contracts";
import { createDryRunWakeTimer, ROUTINE_JOB_KIND, SYSTEM_QUEUE } from "../src/index.ts";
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
      deps: { goals: { get: (id: string) => (id === "gol_traffic" ? ({ reviewCron: "0 9 * * 2", status: "active" } as never) : undefined) } },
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
  it("webhook: fires matching routines for authenticated callers, dedupes deliveries, refuses huge bodies", () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({ id: "rtn_hook", trigger: { kind: "webhook", path: "/github/push/" } }));
    expect(scheduler.handleWebhook("unknown", {}, { authenticated: true })).toEqual({ matched: 0, jobIds: [] });
    const res = scheduler.handleWebhook("github/push", { ref: "main" }, { deliveryId: "d1", authenticated: true });
    expect(res.matched).toBe(1);
    expect(scheduler.getJob(res.jobIds[0]!)!.payload).toMatchObject({ event: { path: "github/push", body: { ref: "main" } }, eventSource: "webhook:github/push" });
    expect(scheduler.handleWebhook("/github/push", { ref: "main" }, { deliveryId: "d1", authenticated: true })).toMatchObject({ duplicate: true, jobIds: [] });
    expect(() => scheduler.handleWebhook("github/push", { blob: "x".repeat(300_000) }, { authenticated: true })).toThrow(
      expect.objectContaining({ code: "payload-too-large", status: 413 }),
    );
  });

  it("webhook: a caller without a session needs the routine's token", () => {
    const { scheduler } = makeEnv();
    const token = "s3cret-token-0123456789";
    scheduler.upsertRoutine(routine({ id: "rtn_tok", trigger: { kind: "webhook", path: "orders", token } }));
    scheduler.upsertRoutine(routine({ id: "rtn_open", trigger: { kind: "webhook", path: "orders" } }));
    const unauthorized = expect.objectContaining({ code: "unauthorized", status: 401 });
    expect(() => scheduler.handleWebhook("orders", { n: 1 })).toThrow(unauthorized);
    expect(() => scheduler.handleWebhook("orders", { n: 1 }, { token: "wrong-token-0123456789" })).toThrow(unauthorized);
    expect(() => scheduler.handleWebhook("nowhere", { n: 1 }, { token })).toThrow(unauthorized);
    expect(scheduler.jobs()).toHaveLength(0);

    const res = scheduler.handleWebhook("orders", { n: 1 }, { token });
    expect(res.matched).toBe(1);
    expect(scheduler.getJob(res.jobIds[0]!)!.routineId).toBe("rtn_tok");
    expect(scheduler.handleWebhook("orders", { n: 2 }, { authenticated: true }).matched).toBe(2);
  });

  it("webhook: a burst while a run is still queued becomes one run with the newest body", async () => {
    const { scheduler } = makeEnv();
    scheduler.upsertRoutine(routine({ id: "rtn_hook", trigger: { kind: "webhook", path: "orders" } }));
    scheduler.upsertRoutine(routine({ id: "rtn_other", agentId: "agt_other", trigger: { kind: "webhook", path: "other" } }));
    const fired: string[] = [];
    const first = scheduler.handleWebhook("orders", { order: 1 }, { authenticated: true });
    const second = scheduler.handleWebhook("orders", { order: 2 }, { authenticated: true });
    const third = scheduler.handleWebhook("orders", { order: 3 }, { authenticated: true });
    scheduler.handleWebhook("other", { x: 1 }, { authenticated: true });
    expect(second.jobIds).toEqual(first.jobIds);
    expect(third.jobIds).toEqual(first.jobIds);
    const jobs = scheduler.jobs({ routineId: "rtn_hook" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload).toMatchObject({ event: { body: { order: 3 } }, coalesced: 2 });
    expect(scheduler.jobs({ routineId: "rtn_other" })).toHaveLength(1);

    scheduler.registerHandler(ROUTINE_JOB_KIND, async (job, ctl) => {
      if (job.routineId === "rtn_hook") fired.push(String((job.payload.event as { body: { order: number } }).body.order));
      if (!job.payload.taskId) {
        ctl.checkpoint({ taskId: `tsk_${job.id}` });
        ctl.wait(`task:tsk_${job.id}`);
      }
      return { nothing: true };
    });
    await scheduler.tick();
    expect(scheduler.getJob(first.jobIds[0]!)!.status).toBe("waiting");
    const during = scheduler.handleWebhook("orders", { order: 4 }, { authenticated: true });
    expect(during.jobIds).not.toEqual(first.jobIds);
    expect(scheduler.handleWebhook("orders", { order: 5 }, { authenticated: true }).jobIds).toEqual(during.jobIds);
    expect(scheduler.getJob(first.jobIds[0]!)!.payload.event).toMatchObject({ body: { order: 3 } });
    expect(scheduler.getJob(during.jobIds[0]!)!.payload.event).toMatchObject({ body: { order: 5 } });
    expect(fired).toEqual(["3"]);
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

describe("routines: language", () => {
  it("writes its notifications in Settings.locale as it is when the notification is written", async () => {
    let locale: "nl" | "en" = "en";
    const { scheduler, notifications, clock } = makeEnv({ deps: { locale: () => locale } });
    scheduler.upsertRoutine(routine({}));
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => {
      throw new Error(`provider unavailable (${locale})`);
    });
    for (const l of ["en", "nl"] as const) {
      locale = l;
      scheduler.runRoutineNow("rtn_daily");
      await scheduler.tick();
      clock.advance(1000);
      await scheduler.tick();
    }
    expect(notifications.map((n) => n.title)).toEqual(["Routine failed: Daily check", "Routine mislukt: Daily check"]);
  });
});

describe("routines: a broken routine is isolated", () => {
  it("a goal whose review cron stops parsing is reported once and does not block other work", async () => {
    let reviewCron = "0 9 * * 2";
    const { scheduler, clock, bus } = makeEnv({ deps: { goals: { get: () => ({ reviewCron, status: "active" }) as never } } });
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

  it("an unknown scheduler timezone does not stop the engine from starting", async () => {
    const { scheduler } = makeEnv({ deps: { timezone: "Mars/Olympus" } });
    scheduler.upsertRoutine(routine({ quietWhenNothing: true }));
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => ({ nothing: true }));
    scheduler.runRoutineNow("rtn_daily");
    await scheduler.tick();
    expect(scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z").map((l) => l.kind)).toEqual(["nothing"]);
  });

  it("rejects a cron routine with an unknown timezone", () => {
    const { scheduler } = makeEnv();
    expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "cron", expr: "0 8 * * *", tz: "Mars/Olympus" } }))).toThrow();
  });
});

describe("routines that run a system job (Routine.job)", () => {
  it("enqueue job.kind with job.payload + routineId in the system queue, no agent, and stay quiet", async () => {
    const { scheduler, clock, bus, notifications } = makeEnv();
    const fired: TeamBotEvent[] = [];
    bus.subscribe((e) => fired.push(e), (e) => e.type === "routine.fired");
    const seen: Record<string, unknown>[] = [];
    scheduler.registerHandler("knowledge.watch", async (job) => {
      seen.push(job.payload);
      return { watcherId: job.payload.watcherId, newItems: 0 };
    });
    const r = scheduler.upsertRoutine(
      Routine.parse({
        id: systemRoutineId("knowledge.watch"),
        name: "Watch the SEO blogs",
        trigger: { kind: "cron", expr: "0 8 * * *", tz: "Europe/Amsterdam" },
        instruction: "",
        job: { kind: "knowledge.watch", payload: { watcherId: "wat_seo" } },
        createdAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    clock.set("2026-12-08T07:00:00.000Z");
    await scheduler.tick();
    await scheduler.tick();
    const [job] = scheduler.jobs({ routineId: r.id });
    expect(job).toMatchObject({ queue: SYSTEM_QUEUE, kind: "knowledge.watch", status: "succeeded", routineId: r.id });
    expect(job!.agentId).toBeUndefined();
    expect(seen[0]).toMatchObject({ watcherId: "wat_seo", routineId: r.id, scheduledFor: "2026-12-08T07:00:00.000Z" });
    expect(fired).toHaveLength(1);
    expect(fired[0]!.agentId).toBeUndefined();
    expect(notifications).toHaveLength(0);
    expect(scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z").map((l) => l.kind)).toEqual(["nothing"]);
  });

  it("a system job that reports something notifies like any routine", async () => {
    const { scheduler, notifications } = makeEnv();
    scheduler.registerHandler("computer.check-logins", async () => ({ summary: "The Search Console login expired.", needsYou: true }));
    scheduler.upsertRoutine(
      Routine.parse({
        id: systemRoutineId("computer.check-logins"),
        name: "Check logins",
        trigger: { kind: "interval", everyMinutes: 1440 },
        instruction: "",
        job: { kind: "computer.check-logins" },
        createdAt: "2026-12-01T00:00:00.000Z",
      }),
    );
    scheduler.runRoutineNow(systemRoutineId("computer.check-logins"));
    await scheduler.tick();
    expect(notifications).toEqual([expect.objectContaining({ body: "The Search Console login expired.", reason: "needs-you" })]);
  });

  it("refuses a routine without a job and without an agent, and invalid routines, as 400", () => {
    const { scheduler } = makeEnv();
    const noAgent = Routine.parse({ id: "rtn_x", name: "x", trigger: { kind: "interval", everyMinutes: 5 }, instruction: "x", createdAt: "2026-12-01T00:00:00.000Z" });
    expect(() => scheduler.upsertRoutine(noAgent)).toThrow(expect.objectContaining({ code: "invalid-routine", status: 400 }));
    expect(() => scheduler.upsertRoutine({ id: "rtn_y" } as never)).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => scheduler.runRoutineNow("rtn_missing")).toThrow(expect.objectContaining({ code: "not-found", status: 404 }));
    expect(() => scheduler.enqueue("system", "w", {}, { runAt: "not a date" })).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe("goal-check routines", () => {
  const goal = (status: string) => ({ reviewCron: "0 9 * * 2", status }) as never;

  it("run only while the goal exists and is active; otherwise skip silently", async () => {
    const goals = new Map<string, unknown>([["gol_traffic", goal("active")]]);
    const { scheduler, clock, notifications } = makeEnv({ deps: { goals: { get: (id: string) => goals.get(id) as never } } });
    const r = scheduler.upsertRoutine(routine({ id: "rtn_goal", trigger: { kind: "goal-check", goalId: "gol_traffic" } }));
    expect(r.nextRunAt).toBe("2026-12-08T08:00:00.000Z");
    expect(scheduler.calendar("2026-12-08T00:00:00.000Z", "2026-12-16T00:00:00.000Z")).toHaveLength(2);

    goals.set("gol_traffic", goal("paused"));
    expect(scheduler.calendar("2026-12-08T00:00:00.000Z", "2026-12-16T00:00:00.000Z")).toHaveLength(0);
    expect(() => scheduler.runRoutineNow("rtn_goal")).toThrow(expect.objectContaining({ code: "goal-inactive", status: 409 }));
    clock.set("2026-12-08T08:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_goal" })).toHaveLength(0);
    expect(scheduler.routines()[0]!.nextRunAt).toBe("2026-12-15T08:00:00.000Z");

    goals.set("gol_traffic", goal("active"));
    clock.set("2026-12-15T08:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_goal" })).toHaveLength(1);
    expect(scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z")).toEqual([]);

    goals.delete("gol_traffic");
    clock.set("2026-12-22T08:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_goal" })).toHaveLength(1);
    expect(notifications).toHaveLength(0);
  });

  it("does not keep a wake timer for a routine whose goal is not active", async () => {
    const wake = createDryRunWakeTimer();
    const { scheduler } = makeEnv({ deps: { wakeTimer: wake, goals: { get: () => goal("dropped") } } });
    scheduler.upsertRoutine(routine({ id: "rtn_goal", wakePc: true, trigger: { kind: "goal-check", goalId: "gol_gone" } }));
    await new Promise((r) => setTimeout(r, 0));
    expect(wake.current).toBeUndefined();
  });
});

describe("daily summary folding", () => {
  it("a routine that finds nothing many times a day is one summary line per day", async () => {
    const { scheduler, clock } = makeEnv();
    scheduler.upsertRoutine(routine({ id: "rtn_hourly", trigger: { kind: "webhook", path: "ping" } }));
    let n = 0;
    scheduler.registerHandler(ROUTINE_JOB_KIND, async () => ({ nothing: true, summary: `check ${++n}` }));
    for (let i = 0; i < 3; i++) {
      scheduler.runRoutineNow("rtn_hourly");
      await scheduler.tick();
      clock.advance(60 * 60_000);
    }
    let lines = scheduler.summary("2026-12-08T00:00:00.000Z", "2026-12-09T00:00:00.000Z");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "nothing", data: { count: 3, summary: "check 3", firstAt: "2026-12-08T06:00:00.000Z" } });

    clock.set("2026-12-09T07:00:00.000Z");
    scheduler.runRoutineNow("rtn_hourly");
    await scheduler.tick();
    lines = scheduler.summary("2026-12-08T00:00:00.000Z", "2026-12-10T00:00:00.000Z");
    expect(lines.map((l) => l.kind)).toEqual(["nothing", "nothing"]);
    expect(lines[1]!.data.count).toBeUndefined();
  });
});
