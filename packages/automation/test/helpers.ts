import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Routine, type Notifier } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createScheduler } from "../src/index.ts";
import type { SchedulerDeps } from "../src/index.ts";

export function makeClock(startIso: string) {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    iso: () => new Date(t).toISOString(),
    advance(ms: number) {
      t += ms;
    },
    set(iso: string) {
      t = Date.parse(iso);
    },
  };
}

export type Notification = Parameters<Notifier["notify"]>[0];

export function makeEnv(opts: { start?: string; db?: Db; deps?: Partial<SchedulerDeps>; options?: SchedulerDeps["options"] } = {}) {
  const clock = makeClock(opts.start ?? "2026-12-08T06:00:00.000Z");
  const db = opts.db ?? Db.memory();
  const bus = new EventLog(db);
  const notifications: Notification[] = [];
  const notifier: Pick<Notifier, "notify"> = { notify: (n) => void notifications.push(n) };
  const scheduler = createScheduler({
    db,
    bus,
    notifier,
    now: clock.now,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    locale: "en",
    timezone: "Europe/Amsterdam",
    ...opts.deps,
    options: { pollMs: 3_600_000, backoffMs: () => 1000, ...opts.options },
  });
  return { clock, db, bus, notifications, scheduler };
}

export function routine(over: Record<string, unknown>): Routine {
  return Routine.parse({
    id: "rtn_daily",
    name: "Daily check",
    agentId: "agt_seo",
    instruction: "Check the rankings and report only real changes.",
    trigger: { kind: "cron", expr: "0 8 * * *", tz: "Europe/Amsterdam" },
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  });
}

export function tempDir(prefix = "tb-automation-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await sleep(20);
  }
}
