import { newId } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";
import type { JobRecord, PauseScope } from "./types.ts";

type JobStatus = JobRecord["status"];

interface JobRow {
  id: string;
  queue: string;
  kind: string;
  agent_id: string | null;
  routine_id: string | null;
  payload: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: string;
  lease_until: string | null;
  lease_owner: string | null;
  wait_for: string | null;
  last_error: string | null;
  result: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

/** Signal data a resumed job received, by wait key. */
export const SIGNALS_KEY = "$signals";

export function signalData(job: { payload: Record<string, unknown> }, on: string): Record<string, unknown> | undefined {
  const all = job.payload[SIGNALS_KEY];
  if (!all || typeof all !== "object") return undefined;
  const v = (all as Record<string, unknown>)[on];
  return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

const toRecord = (r: JobRow): JobRecord => {
  const out: JobRecord = {
    id: r.id,
    queue: r.queue,
    kind: r.kind,
    payload: fromJson<Record<string, unknown>>(r.payload, {}),
    status: r.status,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    runAt: r.run_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (r.lease_until) out.leaseUntil = r.lease_until;
  if (r.wait_for) out.waitFor = r.wait_for;
  if (r.last_error) out.lastError = r.last_error;
  if (r.agent_id) out.agentId = r.agent_id;
  if (r.routine_id) out.routineId = r.routine_id;
  if (r.result !== null) out.result = fromJson<unknown>(r.result, undefined);
  if (r.finished_at) out.finishedAt = r.finished_at;
  return out;
};

const ACTIVE: JobStatus[] = ["queued", "waiting", "running"];
const MAX_ERROR = 2000;
const clip = (s: string) => (s.length > MAX_ERROR ? `${s.slice(0, MAX_ERROR)}…` : s);

export class JobStore {
  private db: Db;
  private now: () => Date;

  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  private row(id: string): JobRow | undefined {
    return this.db.get<JobRow>("SELECT * FROM automation_jobs WHERE id = ?", [id]);
  }

  enqueue(input: {
    queue: string;
    kind: string;
    payload: Record<string, unknown>;
    runAt?: string;
    maxAttempts?: number;
    agentId?: string;
    routineId?: string;
  }): JobRecord {
    const id = newId("job");
    const at = this.iso();
    const runAtMs = input.runAt === undefined ? NaN : Date.parse(input.runAt);
    if (input.runAt !== undefined && Number.isNaN(runAtMs)) throw new Error(`invalid runAt: ${input.runAt}`);
    const runAt = input.runAt === undefined ? at : new Date(runAtMs).toISOString();
    const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? 3));
    this.db.run(
      `INSERT INTO automation_jobs (id, queue, kind, agent_id, routine_id, payload, status, attempts, max_attempts, run_at, created_at, updated_at, seq)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM automation_jobs))`,
      [id, input.queue, input.kind, input.agentId ?? null, input.routineId ?? null, toJson(input.payload), maxAttempts, runAt, at, at],
    );
    return this.get(id)!;
  }

  get(id: string): JobRecord | undefined {
    const r = this.row(id);
    return r ? toRecord(r) : undefined;
  }

  list(filter: { queue?: string; agentId?: string; routineId?: string; status?: JobStatus[]; limit?: number } = {}): JobRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.queue) (where.push("queue = ?"), params.push(filter.queue));
    if (filter.agentId) (where.push("agent_id = ?"), params.push(filter.agentId));
    if (filter.routineId) (where.push("routine_id = ?"), params.push(filter.routineId));
    if (filter.status?.length) (where.push(`status IN (${filter.status.map(() => "?").join(",")})`), params.push(...filter.status));
    params.push(filter.limit ?? 200);
    const sql = `SELECT * FROM automation_jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq DESC LIMIT ?`;
    return this.db.all<JobRow>(sql, params).map(toRecord);
  }

  runningByQueue(): Map<string, number> {
    const rows = this.db.all<{ queue: string; n: number }>("SELECT queue, COUNT(*) AS n FROM automation_jobs WHERE status = 'running' GROUP BY queue");
    return new Map(rows.map((r) => [r.queue, r.n]));
  }

  /**
   * Claims due jobs optimistically: each claim is a conditional UPDATE, so two processes never run the same job, and
   * the per-queue limit is checked in that same statement, so two processes cannot both fill an agent queue's one slot.
   * Paused and full queues are filtered in SQL so a large backlog in one of them cannot starve the others.
   */
  claim(opts: {
    owner: string;
    leaseMs: number;
    kinds: string[];
    max: number;
    limitFor: (queue: string) => number;
    pausedQueues: Set<string>;
    pausedAgents: Set<string>;
  }): JobRecord[] {
    if (opts.max <= 0 || opts.kinds.length === 0 || opts.pausedQueues.has("*")) return [];
    const now = this.iso();
    const running = this.runningByQueue();
    const skipQueues = [...opts.pausedQueues, ...[...running].filter(([q, n]) => n >= opts.limitFor(q)).map(([q]) => q)];
    const skipAgents = [...opts.pausedAgents];
    const marks = (xs: unknown[]) => xs.map(() => "?").join(",");
    const candidates = this.db.all<JobRow>(
      `SELECT * FROM automation_jobs WHERE status = 'queued' AND run_at <= ? AND kind IN (${marks(opts.kinds)})
       ${skipQueues.length ? `AND queue NOT IN (${marks(skipQueues)})` : ""}
       ${skipAgents.length ? `AND (agent_id IS NULL OR agent_id NOT IN (${marks(skipAgents)}))` : ""}
       ORDER BY run_at, seq LIMIT 500`,
      [now, ...opts.kinds, ...skipQueues, ...skipAgents],
    );
    const blocked = new Set<string>();
    const claimed: JobRecord[] = [];
    for (const c of candidates) {
      if (claimed.length >= opts.max) break;
      if (blocked.has(c.queue)) continue;
      const n = running.get(c.queue) ?? 0;
      const limit = opts.limitFor(c.queue);
      if (n >= limit) {
        blocked.add(c.queue);
        continue;
      }
      const res = this.db.run(
        `UPDATE automation_jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND status = 'queued' AND (SELECT COUNT(*) FROM automation_jobs WHERE queue = ? AND status = 'running') < ?`,
        [opts.owner, this.iso(opts.leaseMs), now, c.id, c.queue, limit],
      );
      if (res.changes !== 1) continue;
      running.set(c.queue, n + 1);
      claimed.push(this.get(c.id)!);
    }
    return claimed;
  }

  /** Extends a lease. False when the job is no longer ours (cancelled elsewhere or recovered). */
  renew(id: string, owner: string, leaseMs: number): boolean {
    return (
      this.db.run("UPDATE automation_jobs SET lease_until = ? WHERE id = ? AND lease_owner = ? AND status = 'running'", [this.iso(leaseMs), id, owner])
        .changes === 1
    );
  }

  complete(id: string, owner: string, result: unknown): boolean {
    const at = this.iso();
    return (
      this.db.run(
        `UPDATE automation_jobs SET status = 'succeeded', result = ?, lease_until = NULL, lease_owner = NULL, wait_for = NULL, finished_at = ?, updated_at = ?
         WHERE id = ? AND lease_owner = ? AND status = 'running'`,
        [toJson(result), at, at, id, owner],
      ).changes === 1
    );
  }

  fail(id: string, owner: string, error: string, opts: { permanent: boolean; backoffMs: (attempt: number) => number }): "retry" | "dead" | "gone" {
    const r = this.row(id);
    if (!r || r.status !== "running" || r.lease_owner !== owner) return "gone";
    const at = this.iso();
    const dead = opts.permanent || r.attempts >= r.max_attempts;
    const res = dead
      ? this.db.run(
          `UPDATE automation_jobs SET status = 'failed', last_error = ?, lease_until = NULL, lease_owner = NULL, finished_at = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?`,
          [clip(error), at, at, id, owner],
        )
      : this.db.run(
          `UPDATE automation_jobs SET status = 'queued', last_error = ?, run_at = ?, lease_until = NULL, lease_owner = NULL, updated_at = ?
           WHERE id = ? AND status = 'running' AND lease_owner = ?`,
          [clip(error), this.iso(Math.max(0, opts.backoffMs(r.attempts))), at, id, owner],
        );
    if (res.changes !== 1) return "gone";
    return dead ? "dead" : "retry";
  }

  /**
   * Parks a running job on a durable wait. A wait does not use up an attempt. A signal that arrived before the
   * job parked is consumed here, so the job resumes at once instead of waiting forever.
   */
  park(id: string, owner: string, on: string): "parked" | "resumed" | "gone" {
    return this.db.tx(() => {
      const r = this.row(id);
      if (!r || r.status !== "running" || r.lease_owner !== owner) return "gone";
      const at = this.iso();
      const pending = this.db.get<{ id: number; data: string | null }>("SELECT id, data FROM automation_signals WHERE on_key = ? ORDER BY id LIMIT 1", [on]);
      if (pending) {
        this.db.run("DELETE FROM automation_signals WHERE id = ?", [pending.id]);
        const payload = withSignal(fromJson<Record<string, unknown>>(r.payload, {}), on, fromJson<Record<string, unknown>>(pending.data, {}));
        this.db.run(
          `UPDATE automation_jobs SET status = 'queued', payload = ?, attempts = MAX(attempts - 1, 0), run_at = ?, wait_for = NULL, lease_until = NULL, lease_owner = NULL, updated_at = ? WHERE id = ?`,
          [toJson(payload), at, at, id],
        );
        return "resumed";
      }
      const timer = parseTimer(on);
      this.db.run(
        `UPDATE automation_jobs SET status = 'waiting', wait_for = ?, run_at = ?, attempts = MAX(attempts - 1, 0), lease_until = NULL, lease_owner = NULL, updated_at = ? WHERE id = ?`,
        [on, timer ?? r.run_at, at, id],
      );
      return "parked";
    });
  }

  /** Puts a running job back without using an attempt (graceful shutdown). */
  release(id: string, owner: string): boolean {
    return (
      this.db.run(
        `UPDATE automation_jobs SET status = 'queued', attempts = MAX(attempts - 1, 0), lease_until = NULL, lease_owner = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'`,
        [this.iso(), id, owner],
      ).changes === 1
    );
  }

  checkpoint(id: string, owner: string, patch: Record<string, unknown>): boolean {
    return this.db.tx(() => {
      const r = this.row(id);
      if (!r || r.status !== "running" || r.lease_owner !== owner) return false;
      const payload = { ...fromJson<Record<string, unknown>>(r.payload, {}), ...patch };
      this.db.run("UPDATE automation_jobs SET payload = ?, updated_at = ? WHERE id = ?", [toJson(payload), this.iso(), id]);
      return true;
    });
  }

  /** Resumes every job waiting on `on`. With none waiting, the signal is kept (until its TTL) for a job about to park. */
  signal(on: string, data: Record<string, unknown> | undefined, keepPending: boolean): number {
    return this.db.tx(() => {
      const rows = this.db.all<{ id: string; payload: string }>("SELECT id, payload FROM automation_jobs WHERE status = 'waiting' AND wait_for = ?", [on]);
      const at = this.iso();
      for (const r of rows) {
        const payload = withSignal(fromJson<Record<string, unknown>>(r.payload, {}), on, data ?? {});
        this.db.run("UPDATE automation_jobs SET status = 'queued', payload = ?, run_at = ?, wait_for = NULL, updated_at = ? WHERE id = ? AND status = 'waiting'", [
          toJson(payload),
          at,
          at,
          r.id,
        ]);
      }
      if (rows.length === 0 && keepPending) this.db.run("INSERT INTO automation_signals (on_key, data, at) VALUES (?, ?, ?)", [on, toJson(data ?? {}), at]);
      return rows.length;
    });
  }

  /** Timer waits ("timer:<iso>") whose time has come are resumed. */
  promoteTimers(): number {
    const now = this.iso();
    const rows = this.db.all<{ wait_for: string }>("SELECT DISTINCT wait_for FROM automation_jobs WHERE status = 'waiting' AND wait_for LIKE 'timer:%' AND run_at <= ?", [now]);
    let n = 0;
    for (const r of rows) n += this.signal(r.wait_for, { at: now }, false);
    return n;
  }

  waitingKeys(prefix: string): string[] {
    return this.db
      .all<{ wait_for: string }>("SELECT DISTINCT wait_for FROM automation_jobs WHERE status = 'waiting' AND wait_for LIKE ?", [`${prefix}%`])
      .map((r) => r.wait_for);
  }

  /**
   * Running jobs whose lease ran out belong to a process that stopped. They are requeued (or failed with a clear
   * reason once out of attempts), never deleted. Jobs this process runs itself are skipped.
   */
  recoverExpired(local: Set<string>): { requeued: JobRecord[]; failed: JobRecord[] } {
    const now = this.iso();
    const rows = this.db.all<JobRow>("SELECT * FROM automation_jobs WHERE status = 'running' AND (lease_until IS NULL OR lease_until < ?)", [now]);
    const out = { requeued: [] as JobRecord[], failed: [] as JobRecord[] };
    const reason = "lease expired: the process that ran this job stopped";
    for (const r of rows) {
      if (local.has(r.id)) continue;
      const dead = r.attempts >= r.max_attempts;
      const res = this.db.run(
        dead
          ? `UPDATE automation_jobs SET status = 'failed', last_error = ?, lease_until = NULL, lease_owner = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'running' AND lease_until IS ?`
          : `UPDATE automation_jobs SET status = 'queued', last_error = ?, run_at = ?, lease_until = NULL, lease_owner = NULL, updated_at = ? WHERE id = ? AND status = 'running' AND lease_until IS ?`,
        [reason, now, now, r.id, r.lease_until],
      );
      if (res.changes === 1) (dead ? out.failed : out.requeued).push(this.get(r.id)!);
    }
    return out;
  }

  cancel(id: string): JobStatus | undefined {
    const r = this.row(id);
    if (!r || !ACTIVE.includes(r.status)) return undefined;
    const at = this.iso();
    const res = this.db.run(
      `UPDATE automation_jobs SET status = 'cancelled', lease_until = NULL, lease_owner = NULL, wait_for = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = ?`,
      [at, at, id, r.status],
    );
    return res.changes === 1 ? r.status : undefined;
  }

  cancelScope(scope: PauseScope | { routineId: string; statuses: JobStatus[] }): { id: string; status: JobStatus }[] {
    const at = this.iso();
    const [col, key] = "queue" in scope ? ["queue", scope.queue] : "agentId" in scope ? ["agent_id", scope.agentId] : ["routine_id", scope.routineId];
    const statuses = "statuses" in scope ? scope.statuses : ACTIVE;
    const rows = this.db.all<{ id: string; status: JobStatus }>(
      `SELECT id, status FROM automation_jobs WHERE ${col} = ? AND status IN (${statuses.map(() => "?").join(",")})`,
      [key, ...statuses],
    );
    for (const r of rows) {
      this.db.run(
        `UPDATE automation_jobs SET status = 'cancelled', lease_until = NULL, lease_owner = NULL, wait_for = NULL, finished_at = ?, updated_at = ? WHERE id = ?`,
        [at, at, r.id],
      );
    }
    return rows;
  }

  /** Requeues a failed job with a fresh attempt budget; `resetPayload` can drop progress that belongs to the failed run. */
  retry(id: string, resetPayload?: (payload: Record<string, unknown>) => Record<string, unknown>): JobRecord | undefined {
    return this.db.tx(() => {
      const r = this.row(id);
      if (!r || r.status !== "failed") return undefined;
      const payload = resetPayload ? toJson(resetPayload(fromJson<Record<string, unknown>>(r.payload, {}))) : r.payload;
      const at = this.iso();
      this.db.run(
        `UPDATE automation_jobs SET status = 'queued', attempts = 0, payload = ?, run_at = ?, finished_at = NULL, updated_at = ? WHERE id = ? AND status = 'failed'`,
        [payload, at, at, id],
      );
      return this.get(id);
    });
  }

  hasActive(routineId: string): boolean {
    return !!this.db.get("SELECT 1 FROM automation_jobs WHERE routine_id = ? AND status IN ('queued', 'running', 'waiting') LIMIT 1", [routineId]);
  }

  /** Housekeeping touches only finished jobs (succeeded/cancelled) and stale signals. Running, waiting, queued and failed jobs are never deleted. */
  purge(retentionDays: number, signalTtlDays: number): { jobs: number; signals: number } {
    const jobs = this.db.run("DELETE FROM automation_jobs WHERE status IN ('succeeded', 'cancelled') AND finished_at < ?", [
      this.iso(-retentionDays * 86_400_000),
    ]).changes;
    const signals = this.db.run("DELETE FROM automation_signals WHERE at < ?", [this.iso(-signalTtlDays * 86_400_000)]).changes;
    this.db.run("DELETE FROM automation_deliveries WHERE at < ?", [this.iso(-7 * 86_400_000)]);
    return { jobs, signals };
  }

  pause(scope: PauseScope): void {
    const [s, k] = "queue" in scope ? ["queue", scope.queue] : ["agent", scope.agentId];
    this.db.run("INSERT OR IGNORE INTO automation_pauses (scope, key, at) VALUES (?, ?, ?)", [s, k, this.iso()]);
  }

  resume(scope: PauseScope): void {
    const [s, k] = "queue" in scope ? ["queue", scope.queue] : ["agent", scope.agentId];
    this.db.run("DELETE FROM automation_pauses WHERE scope = ? AND key = ?", [s, k]);
  }

  pauses(): { queues: Set<string>; agents: Set<string> } {
    const rows = this.db.all<{ scope: string; key: string }>("SELECT scope, key FROM automation_pauses");
    return {
      queues: new Set(rows.filter((r) => r.scope === "queue").map((r) => r.key)),
      agents: new Set(rows.filter((r) => r.scope === "agent").map((r) => r.key)),
    };
  }

  /** Idempotency for webhook deliveries. Returns false when the key was seen before. */
  remember(key: string): boolean {
    return this.db.run("INSERT OR IGNORE INTO automation_deliveries (key, at) VALUES (?, ?)", [key, this.iso()]).changes === 1;
  }
}

function withSignal(payload: Record<string, unknown>, on: string, data: Record<string, unknown>): Record<string, unknown> {
  const prev = payload[SIGNALS_KEY];
  const signals = prev && typeof prev === "object" ? { ...(prev as Record<string, unknown>) } : {};
  signals[on] = data;
  return { ...payload, [SIGNALS_KEY]: signals };
}

function parseTimer(on: string): string | undefined {
  if (!on.startsWith("timer:")) return undefined;
  const t = Date.parse(on.slice("timer:".length));
  if (Number.isNaN(t)) throw new Error(`invalid timer wait: ${on}`);
  return new Date(t).toISOString();
}
