import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { Approval, type JobHandler, type Scheduler } from "@teambot/contracts";
import { PermanentJobError, signalData } from "../src/index.ts";
import { JobStore } from "../src/queue.ts";
import { makeEnv, sleep, tempDir, until } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("durable job queue", () => {
  it("runs a job and stores its result", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("echo", async (job) => ({ got: job.payload.x }));
    const job = scheduler.enqueue("system", "echo", { x: 42 });
    expect(job.status).toBe("queued");
    await scheduler.tick();
    const done = scheduler.getJob(job.id)!;
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(1);
    expect(done.result).toEqual({ got: 42 });
  });

  it("does not run a job before its runAt", async () => {
    const { scheduler, clock } = makeEnv();
    let runs = 0;
    scheduler.registerHandler("later", async () => void runs++);
    scheduler.enqueue("system", "later", {}, { runAt: new Date(clock.now().getTime() + 60_000).toISOString() });
    await scheduler.tick();
    expect(runs).toBe(0);
    clock.advance(60_000);
    await scheduler.tick();
    expect(runs).toBe(1);
  });

  it("retries with backoff and then dead-letters after maxAttempts", async () => {
    const { scheduler, clock } = makeEnv({ options: { backoffMs: (n) => n * 10_000 } });
    scheduler.registerHandler("flaky", async () => {
      throw new Error("network down");
    });
    const job = scheduler.enqueue("system", "flaky", {}, { maxAttempts: 3 });
    await scheduler.tick();
    let j = scheduler.getJob(job.id)!;
    expect(j.status).toBe("queued");
    expect(j.attempts).toBe(1);
    expect(j.lastError).toBe("network down");
    expect(Date.parse(j.runAt) - clock.now().getTime()).toBe(10_000);

    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.attempts).toBe(1);

    clock.advance(10_000);
    await scheduler.tick();
    j = scheduler.getJob(job.id)!;
    expect(j.attempts).toBe(2);
    expect(Date.parse(j.runAt) - clock.now().getTime()).toBe(20_000);

    clock.advance(20_000);
    await scheduler.tick();
    j = scheduler.getJob(job.id)!;
    expect(j.status).toBe("failed");
    expect(j.attempts).toBe(3);
    expect(scheduler.deadLetters().map((d) => d.id)).toEqual([job.id]);

    const again = scheduler.retry(job.id)!;
    expect(again.status).toBe("queued");
    expect(again.attempts).toBe(0);
  });

  it("sends a permanent error straight to the dead letter list", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("bad", async () => {
      throw new PermanentJobError("invalid input");
    });
    const job = scheduler.enqueue("system", "bad", {}, { maxAttempts: 5 });
    await scheduler.tick();
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "failed", attempts: 1, lastError: "invalid input" });
  });

  it("cancels queued and running jobs; a running job sees its abort signal", async () => {
    const { scheduler } = makeEnv();
    let aborted = false;
    scheduler.registerHandler("long", (_job, ctl) => new Promise((resolve) => ctl.signal.addEventListener("abort", () => ((aborted = true), resolve("x")))));
    const queued = scheduler.enqueue("q1", "long", {}, { runAt: "2030-01-01T00:00:00.000Z" });
    expect(scheduler.cancel(queued.id)).toBe(true);
    expect(scheduler.getJob(queued.id)!.status).toBe("cancelled");

    const run = scheduler.enqueue("q2", "long", {});
    const ticking = scheduler.tick();
    await sleep(10);
    expect(scheduler.getJob(run.id)!.status).toBe("running");
    expect(scheduler.cancel(run.id)).toBe(true);
    await ticking;
    expect(aborted).toBe(true);
    expect(scheduler.getJob(run.id)!.status).toBe("cancelled");
    expect(scheduler.cancel(run.id)).toBe(false);
  });

  it("parks a job on wait() and resumes it on signal() with the signal data", async () => {
    const { scheduler } = makeEnv();
    const seen: unknown[] = [];
    scheduler.registerHandler("needs-approval", async (job, ctl) => {
      const decision = signalData(job, "approval:apr_1");
      if (!decision) ctl.wait("approval:apr_1");
      seen.push(decision);
      return { approved: decision!.status === "approved" };
    });
    const job = scheduler.enqueue("agent:agt_a", "needs-approval", {}, { maxAttempts: 1 });
    await scheduler.tick();
    const parked = scheduler.getJob(job.id)!;
    expect(parked.status).toBe("waiting");
    expect(parked.waitFor).toBe("approval:apr_1");
    expect(parked.attempts).toBe(0);

    expect(scheduler.signal("approval:apr_1", { status: "approved" })).toBe(1);
    await scheduler.tick();
    const done = scheduler.getJob(job.id)!;
    expect(done.status).toBe("succeeded");
    expect(done.result).toEqual({ approved: true });
    expect(seen).toEqual([{ status: "approved" }]);
  });

  it("keeps a signal that arrives before the job parks", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("sub", async (job, ctl) => {
      const r = signalData(job, "task:tsk_fast");
      if (!r) ctl.wait("task:tsk_fast");
      return r;
    });
    expect(scheduler.signal("task:tsk_fast", { status: "done" })).toBe(0);
    const job = scheduler.enqueue("system", "sub", {});
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("queued");
    await scheduler.tick();
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "succeeded", result: { status: "done" } });
  });

  it("resumes timer waits when their time comes", async () => {
    const { scheduler, clock } = makeEnv();
    const at = "2026-12-22T06:00:00.000Z";
    scheduler.registerHandler("check-back", async (job, ctl) => {
      if (!signalData(job, `timer:${at}`)) ctl.wait(`timer:${at}`);
      return "checked";
    });
    const job = scheduler.enqueue("system", "check-back", {});
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("waiting");
    clock.set("2026-12-21T06:00:00.000Z");
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("waiting");
    clock.set(at);
    await scheduler.tick();
    await scheduler.tick();
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "succeeded", result: "checked" });
  });

  it("a parked job survives a restart and is resumed by the next process", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const handler = async (job: { payload: Record<string, unknown> }, ctl: { wait(on: string): never }) => {
      const s = signalData(job, "approval:apr_9");
      if (!s) ctl.wait("approval:apr_9");
      return s;
    };
    const db1 = new Db(file);
    const a = makeEnv({ db: db1 });
    a.scheduler.registerHandler("approve", handler);
    const job = a.scheduler.enqueue("system", "approve", {});
    await a.scheduler.tick();
    await a.scheduler.stop();
    db1.close();

    const db2 = new Db(file);
    cleanups.push(() => db2.close());
    const b = makeEnv({ db: db2 });
    b.scheduler.registerHandler("approve", handler);
    expect(b.scheduler.getJob(job.id)!.status).toBe("waiting");
    expect(b.scheduler.signal("approval:apr_9", { status: "denied" })).toBe(1);
    await b.scheduler.tick();
    expect(b.scheduler.getJob(job.id)).toMatchObject({ status: "succeeded", result: { status: "denied" } });
  });

  it("does not reclaim a long job that never calls heartbeat (Hermes #100401)", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const dbA = new Db(file);
    const dbB = new Db(file);
    cleanups.push(() => (dbA.close(), dbB.close()));
    const realNow = () => new Date();
    let runs = 0;
    const slow = async () => {
      runs++;
      await sleep(1200);
      return "done";
    };
    const sa = makeEnv({ db: dbA, deps: { now: realNow }, options: { leaseMs: 200, pollMs: 50 } }).scheduler;
    const sb = makeEnv({ db: dbB, deps: { now: realNow }, options: { leaseMs: 200, pollMs: 50 } }).scheduler;
    sa.registerHandler("slow", slow);
    sb.registerHandler("slow", slow);
    const job = sa.enqueue("system", "slow", {});
    sa.start();
    await sleep(100);
    sb.start();
    await sleep(1500);
    await sa.idle();
    await sb.idle();
    await sa.stop();
    await sb.stop();
    expect(runs).toBe(1);
    expect(sa.getJob(job.id)).toMatchObject({ status: "succeeded", attempts: 1 });
  });

  it("recovers a job whose process died (lease expired) and runs it again", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const dbA = new Db(file);
    const dbB = new Db(file);
    cleanups.push(() => (dbA.close(), dbB.close()));
    const a = makeEnv({ db: dbA, options: { leaseMs: 60_000 } });
    a.scheduler.registerHandler("work", () => new Promise(() => {}));
    const job = a.scheduler.enqueue("system", "work", {});
    void a.scheduler.tick();
    await sleep(10);
    expect(a.scheduler.getJob(job.id)!.status).toBe("running");

    const b = makeEnv({ db: dbB, start: "2026-12-08T06:05:00.000Z" });
    b.scheduler.registerHandler("work", async () => "second try");
    await b.scheduler.tick();
    await b.scheduler.tick();
    expect(b.scheduler.getJob(job.id)).toMatchObject({ status: "succeeded", attempts: 2, result: "second try" });
  });

  it("graceful stop puts a running job back without using an attempt", async () => {
    const { scheduler } = makeEnv({ options: { shutdownGraceMs: 200 } });
    scheduler.registerHandler("abortable", (_j, ctl) => new Promise((_res, rej) => ctl.signal.addEventListener("abort", () => rej(new Error("aborted")))));
    const job = scheduler.enqueue("system", "abortable", {});
    void scheduler.tick();
    await sleep(10);
    await scheduler.stop();
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("runs an agent queue one job at a time and other queues in parallel", async () => {
    const { scheduler } = makeEnv();
    let active = 0;
    let maxActive = 0;
    scheduler.registerHandler("w", async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(20);
      active--;
    });
    scheduler.enqueue("agent:agt_a", "w", {});
    scheduler.enqueue("agent:agt_a", "w", {});
    await scheduler.tick();
    expect(maxActive).toBe(1);
    expect(scheduler.jobs({ agentId: "agt_a", status: ["succeeded"] })).toHaveLength(1);
    await scheduler.tick();
    expect(scheduler.jobs({ agentId: "agt_a", status: ["succeeded"] })).toHaveLength(2);

    maxActive = 0;
    scheduler.enqueue("agent:agt_b", "w", {});
    scheduler.enqueue("agent:agt_c", "w", {});
    await scheduler.tick();
    expect(maxActive).toBe(2);
  });

  it("pauses and resumes per agent and per queue; stopWork cancels everything in scope", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("w", async () => "ok");
    scheduler.pause({ agentId: "agt_a" });
    scheduler.pause({ queue: "reports" });
    const a = scheduler.enqueue("agent:agt_a", "w", {});
    const r = scheduler.enqueue("reports", "w", {});
    const other = scheduler.enqueue("agent:agt_b", "w", {});
    await scheduler.tick();
    expect(scheduler.getJob(a.id)!.status).toBe("queued");
    expect(scheduler.getJob(r.id)!.status).toBe("queued");
    expect(scheduler.getJob(other.id)!.status).toBe("succeeded");
    expect(scheduler.paused()).toEqual(expect.arrayContaining([{ queue: "reports" }, { agentId: "agt_a" }]));

    scheduler.resume({ agentId: "agt_a" });
    await scheduler.tick();
    expect(scheduler.getJob(a.id)!.status).toBe("succeeded");

    expect(scheduler.stopWork({ queue: "reports" })).toBe(1);
    expect(scheduler.getJob(r.id)!.status).toBe("cancelled");
  });

  it("housekeeping never deletes unfinished work and keeps dead letters visible for the retention period (Hermes #132401)", async () => {
    const { scheduler, clock } = makeEnv({ options: { retentionDays: 30 } });
    scheduler.registerHandler("park", async (_j, ctl) => ctl.wait("approval:apr_long"));
    scheduler.registerHandler("ok", async () => "fine");
    scheduler.registerHandler("bad", async () => {
      throw new PermanentJobError("broken");
    });
    const waiting = scheduler.enqueue("system", "park", {});
    const finished = scheduler.enqueue("system", "ok", {});
    const failed = scheduler.enqueue("system", "bad", {});
    const later = scheduler.enqueue("system", "later-kind", {});
    await scheduler.tick();

    clock.advance(29 * 86_400_000);
    await scheduler.tick();
    expect(scheduler.getJob(finished.id)!.status).toBe("succeeded");
    expect(scheduler.deadLetters().map((j) => j.id)).toEqual([failed.id]);

    clock.advance(2 * 86_400_000);
    await scheduler.tick();
    expect(scheduler.getJob(finished.id)).toBeUndefined();
    expect(scheduler.getJob(failed.id)).toBeUndefined();
    expect(scheduler.deadLetters()).toEqual([]);

    clock.advance(60 * 86_400_000);
    await scheduler.tick();
    expect(scheduler.getJob(waiting.id)!.status).toBe("waiting");
    expect(scheduler.getJob(later.id)!.status).toBe("queued");
  });

  it("leaves jobs of an unknown kind queued until a handler is registered", async () => {
    const { scheduler } = makeEnv();
    const job = scheduler.enqueue("system", "later-kind", {});
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("queued");
    scheduler.registerHandler("later-kind", async () => "now");
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.status).toBe("succeeded");
  });
  it("satisfies the Scheduler contract and accepts contract JobHandlers", async () => {
    const { scheduler } = makeEnv();
    const contract: Scheduler = scheduler;
    const handler: JobHandler = async (job) => job.payload.n;
    contract.registerHandler("contract", handler);
    const job = contract.enqueue("system", "contract", { n: 7 });
    await scheduler.tick();
    expect(scheduler.getJob(job.id)!.result).toBe(7);
  });

  it("handles a handler that throws synchronously without leaking a running slot", async () => {
    const { scheduler } = makeEnv({ options: { maxConcurrent: 1 } });
    scheduler.registerHandler("sync-throw", ((() => {
      throw new PermanentJobError("sync");
    }) as unknown) as JobHandler);
    scheduler.registerHandler("ok", async () => "ok");
    const bad = scheduler.enqueue("system", "sync-throw", {});
    await scheduler.tick();
    expect(scheduler.getJob(bad.id)!.status).toBe("failed");
    const good = scheduler.enqueue("system", "ok", {});
    await scheduler.tick();
    expect(scheduler.getJob(good.id)!.status).toBe("succeeded");
  });

  it("times a job out only when its kind opted in", async () => {
    const { scheduler } = makeEnv();
    let sawAbort = false;
    scheduler.registerHandler(
      "bounded",
      (_j, ctl) => new Promise((_res, rej) => ctl.signal.addEventListener("abort", () => ((sawAbort = true), rej(new Error("aborted"))))),
      { timeoutMs: 50 },
    );
    const job = scheduler.enqueue("system", "bounded", {}, { maxAttempts: 1 });
    await scheduler.tick();
    expect(sawAbort).toBe(true);
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "failed", lastError: "timed out after 50 ms" });
  });

  it("a large backlog in a paused agent queue does not starve other queues", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("w", async () => "ok");
    scheduler.pause({ agentId: "agt_busy" });
    for (let i = 0; i < 600; i++) scheduler.enqueue("agent:agt_busy", "w", {});
    const other = scheduler.enqueue("agent:agt_other", "w", {});
    await scheduler.tick();
    expect(scheduler.getJob(other.id)!.status).toBe("succeeded");
    expect(scheduler.jobs({ agentId: "agt_busy", status: ["queued"], limit: 1000 })).toHaveLength(600);
  });

  it("an agent queue runs one job at a time across two processes", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const dbA = new Db(file);
    const dbB = new Db(file);
    cleanups.push(() => (dbA.close(), dbB.close()));
    let active = 0;
    let maxActive = 0;
    const work = async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(30);
      active--;
    };
    const a = makeEnv({ db: dbA }).scheduler;
    const b = makeEnv({ db: dbB }).scheduler;
    a.registerHandler("w", work);
    b.registerHandler("w", work);
    a.enqueue("agent:agt_one", "w", {});
    a.enqueue("agent:agt_one", "w", {});
    await Promise.all([a.tick(), b.tick()]);
    expect(maxActive).toBe(1);
  });

  it("does nothing when nothing is due: an idle pass starts no job and writes nothing", async () => {
    const { scheduler, notifications } = makeEnv();
    let runs = 0;
    scheduler.registerHandler("w", async () => void runs++);
    await scheduler.tick();
    expect(runs).toBe(0);
    expect(scheduler.jobs()).toHaveLength(0);
    expect(notifications).toHaveLength(0);
  });
});

describe("job events and signals (contracts v2)", () => {
  it("publishes job.updated on every status change, without event or signal data", async () => {
    const { scheduler, bus } = makeEnv();
    const seen: { status: string; payload: Record<string, unknown>; agentId?: string }[] = [];
    bus.subscribe((e) => e.type === "job.updated" && seen.push({ status: e.data.status, payload: e.data.payload, ...(e.agentId ? { agentId: e.agentId } : {}) }));
    scheduler.registerHandler("w", async (job, ctl) => {
      if (!signalData(job, "approval:apr_e")) ctl.wait("approval:apr_e");
      return "ok";
    });
    const job = scheduler.enqueue("agent:agt_a", "w", { event: { big: "x".repeat(1000) }, keep: 1 });
    await scheduler.tick();
    scheduler.signal("approval:apr_e", { status: "approved" });
    await scheduler.tick();
    expect(seen.map((s) => s.status)).toEqual(["queued", "running", "waiting", "queued", "running", "succeeded"]);
    expect(seen.every((s) => s.agentId === "agt_a" && s.payload.keep === 1 && !("event" in s.payload) && !("$signals" in s.payload))).toBe(true);
    expect(scheduler.getJob(job.id)!.payload.event).toEqual({ big: "x".repeat(1000) });
  });

  it("signal() works durably before start(): a parked job resumes and an early signal is kept", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const handler: JobHandler = async (job, ctl) => {
      const s = signalData(job, String(job.payload.key));
      if (!s) ctl.wait(String(job.payload.key));
      return s;
    };
    const db1 = new Db(file);
    const a = makeEnv({ db: db1 });
    a.scheduler.registerHandler("approve", handler);
    const parked = a.scheduler.enqueue("system", "approve", { key: "approval:apr_parked" });
    await a.scheduler.tick();
    await a.scheduler.stop();
    db1.close();

    const db2 = new Db(file);
    cleanups.push(() => db2.close());
    const b = makeEnv({ db: db2 });
    expect(b.scheduler.signal("approval:apr_parked", { status: "approved" })).toBe(1);
    expect(b.scheduler.signal("approval:apr_early", { status: "denied" })).toBe(0);
    b.scheduler.registerHandler("approve", handler);
    const early = b.scheduler.enqueue("system", "approve", { key: "approval:apr_early" });
    b.scheduler.start();
    cleanups.push(() => void b.scheduler.stop());
    await until(() => b.scheduler.getJob(parked.id)!.status === "succeeded" && b.scheduler.getJob(early.id)!.status === "succeeded");
    expect(b.scheduler.getJob(parked.id)!.result).toEqual({ status: "approved" });
    expect(b.scheduler.getJob(early.id)!.result).toEqual({ status: "denied" });
  });

  it("keys are single-use: a repeated signal stores nothing and never wakes a later job", async () => {
    const { scheduler, bus } = makeEnv();
    const handler: JobHandler = async (job, ctl) => {
      const s = signalData(job, "approval:apr_1");
      if (!s) ctl.wait("approval:apr_1");
      return s;
    };
    scheduler.registerHandler("w", handler);
    scheduler.start();
    cleanups.push(() => void scheduler.stop());
    const first = scheduler.enqueue("system", "w", {});
    await until(() => scheduler.getJob(first.id)!.status === "waiting");

    expect(scheduler.signal("approval:apr_1", { status: "approved" })).toBe(1);
    bus.publish({
      type: "approval.resolved",
      data: Approval.parse({ id: "apr_1", agentId: "agt_a", kind: "tool-call", title: "Post", explanation: "Posts a message", status: "denied", createdAt: "2026-12-08T06:00:00.000Z" }),
    });
    expect(scheduler.signal("approval:apr_1", { status: "denied" })).toBe(0);
    await until(() => scheduler.getJob(first.id)!.status === "succeeded");
    expect(scheduler.getJob(first.id)!.result).toEqual({ status: "approved" });

    const second = scheduler.enqueue("system", "w", {});
    await until(() => scheduler.getJob(second.id)!.status === "waiting");
    await sleep(30);
    expect(scheduler.getJob(second.id)!.status).toBe("waiting");
    expect(scheduler.signal("approval:apr_1", { status: "approved" })).toBe(1);
  });

  it("two signals before the job parks leave one pending signal, consumed once", async () => {
    const { scheduler } = makeEnv();
    scheduler.registerHandler("w", async (job, ctl) => {
      const s = signalData(job, "task:tsk_twice");
      if (!s) ctl.wait("task:tsk_twice");
      return s;
    });
    scheduler.signal("task:tsk_twice", { n: 1 });
    scheduler.signal("task:tsk_twice", { n: 2 });
    const a = scheduler.enqueue("system", "w", {});
    const b = scheduler.enqueue("system", "w", {});
    await scheduler.tick();
    await scheduler.tick();
    expect(scheduler.getJob(a.id)).toMatchObject({ status: "succeeded", result: { n: 1 } });
    expect(scheduler.getJob(b.id)!.status).toBe("waiting");
  });
});

describe("stopping (graceful and kill switch)", () => {
  it("graceful stop lets a running job finish within the grace period", async () => {
    const { scheduler } = makeEnv({ options: { shutdownGraceMs: 2000 } });
    let aborted = false;
    scheduler.registerHandler("short", async (_j, ctl) => {
      ctl.signal.addEventListener("abort", () => (aborted = true));
      await sleep(80);
      return "done";
    });
    const job = scheduler.enqueue("system", "short", {});
    scheduler.start();
    await until(() => scheduler.getJob(job.id)!.status === "running");
    await scheduler.stop();
    expect(aborted).toBe(false);
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "succeeded", result: "done" });
    expect(scheduler.isRunning()).toBe(false);
  });

  it("stop({ abort: true }) aborts at once and puts the job back without using an attempt; start() resumes", async () => {
    const { scheduler } = makeEnv({ options: { shutdownGraceMs: 60_000, abortWaitMs: 50 } });
    let runs = 0;
    scheduler.registerHandler("stubborn", async (_j, ctl) => {
      runs++;
      if (runs > 1) return "second run";
      await new Promise<void>((resolve) => ctl.signal.addEventListener("abort", () => setTimeout(resolve, 5_000)));
      return "too late";
    });
    const job = scheduler.enqueue("system", "stubborn", {}, { maxAttempts: 1 });
    scheduler.start();
    await until(() => scheduler.getJob(job.id)!.status === "running");
    const started = Date.now();
    await scheduler.stop({ abort: true });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(scheduler.getJob(job.id)).toMatchObject({ status: "queued", attempts: 0 });

    scheduler.start();
    cleanups.push(() => void scheduler.stop({ abort: true }));
    await until(() => scheduler.getJob(job.id)!.status === "succeeded");
    expect(scheduler.getJob(job.id)!.result).toBe("second run");
  });

  it("a handler that ignores the abort after its timeout is abandoned and the job fails anyway", async () => {
    const { scheduler } = makeEnv({ options: { timeoutGraceMs: 150 } });
    scheduler.registerHandler("deaf", async () => {
      await sleep(400);
      return "ignored the abort";
    }, { timeoutMs: 30 });
    const deaf = scheduler.enqueue("system", "deaf", {}, { maxAttempts: 1 });
    const ticking = scheduler.tick();
    await until(() => scheduler.getJob(deaf.id)!.status === "failed");
    expect(scheduler.getJob(deaf.id)!.lastError).toBe("timed out after 30 ms; the handler did not stop");
    await ticking;
    expect(scheduler.getJob(deaf.id)!.status).toBe("failed");
  });

  it("after a timeout the job keeps its slot until the handler has stopped, so nothing overlaps it", async () => {
    const { scheduler } = makeEnv({ options: { maxConcurrent: 1, pollMs: 10 } });
    let slowRunning = false;
    let overlapped = false;
    scheduler.registerHandler("slow-abort", async (_j, ctl) => {
      slowRunning = true;
      await new Promise((r) => ctl.signal.addEventListener("abort", () => setTimeout(r, 120)));
      slowRunning = false;
      throw new Error("aborted");
    }, { timeoutMs: 30 });
    scheduler.registerHandler("other", async () => {
      if (slowRunning) overlapped = true;
      return "ok";
    });
    const slow = scheduler.enqueue("q1", "slow-abort", {}, { maxAttempts: 1 });
    const other = scheduler.enqueue("q2", "other", {});
    scheduler.start();
    cleanups.push(() => void scheduler.stop());
    await until(() => scheduler.getJob(other.id)!.status === "succeeded");
    expect(overlapped).toBe(false);
    expect(scheduler.getJob(slow.id)).toMatchObject({ status: "failed", lastError: "timed out after 30 ms" });
  });
});

describe("cross-process claim race", () => {
  it("the per-queue limit holds when another process claims between our read and our update", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const file = join(dir, "teambot.db");
    const dbA = new Db(file);
    const dbB = new Db(file);
    cleanups.push(() => (dbA.close(), dbB.close()));
    makeEnv({ db: dbA });
    const clock = () => new Date("2026-12-08T06:00:00.000Z");
    const a = new JobStore(dbA, clock);
    const b = new JobStore(dbB, clock);
    a.enqueue({ queue: "agent:agt_one", kind: "w", payload: {} });
    a.enqueue({ queue: "agent:agt_one", kind: "w", payload: {} });
    const base = { leaseMs: 60_000, kinds: ["w"], max: 4, pausedQueues: new Set<string>(), pausedAgents: new Set<string>() };
    let interleaved = false;
    const claimedByB = b.claim({
      ...base,
      owner: "wrk_b",
      limitFor: () => {
        if (!interleaved) {
          interleaved = true;
          expect(a.claim({ ...base, owner: "wrk_a", limitFor: () => 1 })).toHaveLength(1);
        }
        return 1;
      },
    });
    expect(interleaved).toBe(true);
    expect(claimedByB).toHaveLength(0);
    expect(a.list({ status: ["running"] })).toHaveLength(1);
  });
});
