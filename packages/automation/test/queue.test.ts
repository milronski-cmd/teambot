import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import type { JobHandler, Scheduler } from "@teambot/contracts";
import { PermanentJobError, signalData } from "../src/index.ts";
import { makeEnv, sleep, tempDir } from "./helpers.ts";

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
