import {
  Approval,
  ServiceError,
  actor,
  isPersonActor,
  newId,
  systemClock,
  waitKey,
  type ApprovalService,
  type AuditLog,
  type Clock,
  type EventBus,
  type Scheduler,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";

type Kind = Approval["kind"];

export interface ApprovalServiceDeps {
  db: Db;
  events?: EventBus;
  audit?: AuditLog;
  /** Parked jobs wait on waitKey.approval(id); decide() and expiry signal it so they resume after a restart too. */
  scheduler?: Pick<Scheduler, "signal">;
  /** Time until a pending approval expires (default 24 h). A number, or per approval kind. */
  ttlMs?: number | Partial<Record<Kind, number>>;
  now?: Clock;
}

export interface SecurityApprovalService extends ApprovalService {
  /**
   * `by` is the deciding actor for the audit log (actor.user, actor.device(id), actor.channel(kind, sender)); it
   * must be a person unless via is "policy". Default: actor.user, or actor.system("security") for "policy".
   */
  decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>, by?: string): Approval;
  /** Ends a pending approval now as "expired" (counts as a denial; waiters and parked jobs resume). Idempotent. */
  expire(id: string): Approval | undefined;
  /** Marks overdue approvals expired; returns how many. Also runs lazily on get(), pending(), decided() and waitFor(). */
  sweep(): number;
  /** Deletes approvals decided or expired before `beforeIso`; pending ones are never deleted. Returns how many. */
  prune(beforeIso: string): number;
}

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DECIDED_LIMIT = 20;
const SYSTEM = actor.system("security");

const MIGRATIONS = [
  `CREATE TABLE security_approvals (
     id TEXT PRIMARY KEY, status TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
     created_at TEXT NOT NULL, expires_at TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX security_approvals_status ON security_approvals(status, expires_at);`,
  `ALTER TABLE security_approvals ADD COLUMN decided_at TEXT;
   CREATE INDEX security_approvals_decided ON security_approvals(decided_at);`,
];

const MAX_TIMER_MS = 2_147_483_647;

/**
 * Approvals stored in SQLite, so a pending approval and its decision survive a restart. waitFor() resolves on
 * decide() or expiry (never hangs forever: every approval has a TTL, unlike Hermes' unbounded pending queue).
 */
export function createApprovalService(deps: ApprovalServiceDeps): SecurityApprovalService {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  db.migrate("security.approvals", MIGRATIONS);
  const waiters = new Map<string, Set<(a: Approval) => void>>();

  const ttlFor = (kind: Kind): number => {
    const t = typeof deps.ttlMs === "number" ? deps.ttlMs : deps.ttlMs?.[kind];
    return t !== undefined && t > 0 ? t : DEFAULT_APPROVAL_TTL_MS;
  };

  const fromRow = (row: { json: string; expires_at: string }): Approval => {
    const a = Approval.parse(JSON.parse(row.json));
    return a.expiresAt ? a : { ...a, expiresAt: row.expires_at };
  };

  const load = (id: string): Approval | undefined => {
    const row = db.get<{ json: string; expires_at: string }>("SELECT json, expires_at FROM security_approvals WHERE id = ?", [id]);
    return row ? fromRow(row) : undefined;
  };

  const save = (a: Approval): void => {
    db.run("UPDATE security_approvals SET status = ?, decided_at = ?, json = ? WHERE id = ?", [a.status, a.decidedAt ?? null, JSON.stringify(a), a.id]);
  };

  const overdue = (a: Approval): boolean => a.status === "pending" && a.expiresAt !== undefined && a.expiresAt <= now().toISOString();

  /** Side effects after a committed change: a failing listener must not undo the decision or strand waiters. */
  const safely = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      console.error(`[security] approval ${what} failed`, err);
    }
  };

  const settle = (a: Approval, by: string): void => {
    const set = waiters.get(a.id);
    waiters.delete(a.id);
    for (const resolve of set ?? []) resolve(a);
    safely("event", () => deps.events?.publish({ type: "approval.resolved", agentId: a.agentId, ...(a.runId ? { runId: a.runId } : {}), ...(a.taskId ? { taskId: a.taskId } : {}), data: a }));
    safely("audit", () => deps.audit?.append(by, `approval.${a.status}`, a.id, {
      kind: a.kind, agentId: a.agentId, scope: a.scope, via: a.decidedVia, title: a.title,
    }));
    safely("signal", () => deps.scheduler?.signal(waitKey.approval(a.id), { status: a.status, ...(a.scope ? { scope: a.scope } : {}) }));
  };

  const expire = (id: string): Approval | undefined => {
    const changed = db.tx(() => {
      const cur = load(id);
      if (!cur || cur.status !== "pending") return undefined;
      const a: Approval = { ...cur, status: "expired", decidedAt: now().toISOString() };
      save(a);
      return a;
    });
    if (changed) settle(changed, SYSTEM);
    return changed ?? load(id);
  };

  const current = (id: string): Approval | undefined => {
    const a = load(id);
    return a && overdue(a) ? expire(id) : a;
  };

  const sweep = (): number => {
    const due = db.all<{ id: string }>("SELECT id FROM security_approvals WHERE status = 'pending' AND expires_at <= ?", [now().toISOString()]);
    let n = 0;
    for (const { id } of due) if (expire(id)?.status === "expired") n++;
    return n;
  };

  return {
    request(input) {
      const at = now();
      const { scope: _scope, decidedVia: _via, decidedAt: _at, expiresAt: _exp, ...rest } = input as typeof input & Partial<Pick<Approval, "expiresAt">>;
      const createdAt = at.toISOString();
      const expiresAt = new Date(at.getTime() + ttlFor(rest.kind)).toISOString();
      const a = Approval.parse({ ...rest, id: newId("apr"), status: "pending", createdAt, expiresAt });
      db.run(
        "INSERT INTO security_approvals (id, status, agent_id, kind, created_at, expires_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [a.id, a.status, a.agentId, a.kind, a.createdAt, expiresAt, JSON.stringify(a)],
      );
      safely("event", () => deps.events?.publish({ type: "approval.requested", agentId: a.agentId, ...(a.runId ? { runId: a.runId } : {}), ...(a.taskId ? { taskId: a.taskId } : {}), data: a }));
      safely("audit", () => deps.audit?.append(actor.agent(a.agentId), "approval.requested", a.id, { kind: a.kind, title: a.title, runId: a.runId, taskId: a.taskId, expiresAt }));
      return a;
    },

    decide(id, approve, scope, via, by) {
      const who = by ?? (via === "policy" ? SYSTEM : actor.user);
      if (via !== "policy" && !isPersonActor(who)) throw new ServiceError("not-a-person", 403, `only a person can decide approval ${id}, not ${who}`);
      const decided = db.tx(() => {
        const cur = load(id);
        if (!cur) throw new ServiceError("not-found", 404, `approval ${id} not found`);
        if (cur.status !== "pending") return { a: cur, changed: false };
        if (overdue(cur)) return { a: cur, changed: false, overdue: true };
        const a: Approval = { ...cur, status: approve ? "approved" : "denied", ...(scope ? { scope } : {}), decidedVia: via, decidedAt: now().toISOString() };
        save(a);
        return { a, changed: true };
      });
      if ("overdue" in decided) return expire(id) ?? decided.a;
      if (decided.changed) settle(decided.a, who);
      return decided.a;
    },

    get: current,

    pending() {
      sweep();
      return db
        .all<{ json: string; expires_at: string }>("SELECT json, expires_at FROM security_approvals WHERE status = 'pending' ORDER BY created_at, id")
        .map(fromRow);
    },

    decided(opts = {}) {
      sweep();
      const limit = opts.limit !== undefined && opts.limit > 0 ? Math.floor(opts.limit) : DEFAULT_DECIDED_LIMIT;
      return db
        .all<{ json: string; expires_at: string }>(
          `SELECT json, expires_at FROM security_approvals
           WHERE status != 'pending' AND COALESCE(decided_at, expires_at) >= ?
           ORDER BY COALESCE(decided_at, expires_at) DESC, id DESC LIMIT ?`,
          [opts.since ?? "", limit],
        )
        .map(fromRow);
    },

    waitFor(id, signal) {
      return new Promise<Approval>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new DOMException("aborted", "AbortError"));
        const cur = current(id);
        if (!cur) return reject(new ServiceError("not-found", 404, `approval ${id} not found`));
        if (cur.status !== "pending") return resolve(cur);
        const deadline = Date.parse(cur.expiresAt ?? now().toISOString());

        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (): void => {
          const left = deadline - now().getTime();
          timer = setTimeout(() => {
            if (left > MAX_TIMER_MS) return arm();
            const a = expire(id);
            if (a && a.status !== "pending") done(a);
          }, Math.max(0, Math.min(left, MAX_TIMER_MS)));
          timer.unref?.();
        };
        const onAbort = (): void => {
          cleanup();
          reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        };
        const done = (a: Approval): void => {
          cleanup();
          resolve(a);
        };
        const cleanup = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          waiters.get(id)?.delete(done);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        let set = waiters.get(id);
        if (!set) waiters.set(id, (set = new Set()));
        set.add(done);
        arm();
      });
    },

    expire,
    sweep,

    prune(beforeIso) {
      return db.run(
        "DELETE FROM security_approvals WHERE status != 'pending' AND min(COALESCE(decided_at, expires_at), expires_at) < ?",
        [beforeIso],
      ).changes;
    },
  };
}
