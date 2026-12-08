import { Approval, newId, type ApprovalService, type AuditLog, type EventBus, type Scheduler } from "@teambot/contracts";
import type { Db } from "@teambot/store";

type Kind = Approval["kind"];

export interface ApprovalServiceDeps {
  db: Db;
  events?: EventBus;
  audit?: AuditLog;
  /** Parked jobs wait on `approval:<id>`; decide() and expiry signal it so they resume after a restart too. */
  scheduler?: Pick<Scheduler, "signal">;
  /** Time until a pending approval expires (default 24 h). A number, or per approval kind. */
  ttlMs?: number | Partial<Record<Kind, number>>;
  now?: () => Date;
}

export interface SecurityApprovalService extends ApprovalService {
  // CONTRACT-PROPOSAL: ApprovalService.get(id) — callers need to read a decided approval without waiting.
  get(id: string): Approval | undefined;
  // CONTRACT-PROPOSAL: Approval.expiresAt — shown on the card so the user knows when it lapses.
  expiresAt(id: string): string | undefined;
  /** Marks overdue approvals expired; returns how many. Also runs lazily on pending() and waitFor(). */
  sweep(): number;
}

export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const approvalSignal = (id: string): string => `approval:${id}`;

const MIGRATIONS = [
  `CREATE TABLE security_approvals (
     id TEXT PRIMARY KEY, status TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
     created_at TEXT NOT NULL, expires_at TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX security_approvals_status ON security_approvals(status, expires_at);`,
];

const MAX_TIMER_MS = 2_147_483_647;

/**
 * Approvals stored in SQLite, so a pending approval and its decision survive a restart. waitFor() resolves on
 * decide() or expiry (never hangs forever: every approval has a TTL, unlike Hermes' unbounded pending queue).
 */
export function createApprovalService(deps: ApprovalServiceDeps): SecurityApprovalService {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  db.migrate("security.approvals", MIGRATIONS);
  const waiters = new Map<string, Set<(a: Approval) => void>>();

  const ttlFor = (kind: Kind): number => {
    const t = typeof deps.ttlMs === "number" ? deps.ttlMs : deps.ttlMs?.[kind];
    return t !== undefined && t > 0 ? t : DEFAULT_APPROVAL_TTL_MS;
  };

  const load = (id: string): { approval: Approval; expiresAt: string } | undefined => {
    const row = db.get<{ json: string; expires_at: string }>("SELECT json, expires_at FROM security_approvals WHERE id = ?", [id]);
    return row ? { approval: Approval.parse(JSON.parse(row.json)), expiresAt: row.expires_at } : undefined;
  };

  const save = (a: Approval): void => {
    db.run("UPDATE security_approvals SET status = ?, json = ? WHERE id = ?", [a.status, JSON.stringify(a), a.id]);
  };

  /** Side effects after a committed change: a failing listener must not undo the decision or strand waiters. */
  const safely = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      console.error(`[security] approval ${what} failed`, err);
    }
  };

  const settle = (a: Approval): void => {
    const set = waiters.get(a.id);
    waiters.delete(a.id);
    for (const resolve of set ?? []) resolve(a);
    safely("event", () => deps.events?.publish({ type: "approval.resolved", agentId: a.agentId, ...(a.runId ? { runId: a.runId } : {}), ...(a.taskId ? { taskId: a.taskId } : {}), data: a }));
    safely("audit", () => deps.audit?.append(a.decidedVia === "policy" || a.status === "expired" ? "system" : `user:${a.decidedVia ?? "unknown"}`, `approval.${a.status}`, a.id, {
      kind: a.kind, agentId: a.agentId, scope: a.scope, via: a.decidedVia, title: a.title,
    }));
    safely("signal", () => deps.scheduler?.signal(approvalSignal(a.id), { status: a.status, ...(a.scope ? { scope: a.scope } : {}) }));
  };

  const expire = (id: string): Approval | undefined => {
    const changed = db.tx(() => {
      const cur = load(id);
      if (!cur || cur.approval.status !== "pending") return undefined;
      const a: Approval = { ...cur.approval, status: "expired", decidedAt: now().toISOString() };
      save(a);
      return a;
    });
    if (changed) settle(changed);
    return changed ?? load(id)?.approval;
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
      const { scope: _scope, decidedVia: _via, decidedAt: _at, ...rest } = input;
      const a = Approval.parse({ ...rest, id: newId("apr"), status: "pending", createdAt: at.toISOString() });
      const expiresAt = new Date(at.getTime() + ttlFor(a.kind)).toISOString();
      db.run(
        "INSERT INTO security_approvals (id, status, agent_id, kind, created_at, expires_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [a.id, a.status, a.agentId, a.kind, a.createdAt, expiresAt, JSON.stringify(a)],
      );
      safely("event", () => deps.events?.publish({ type: "approval.requested", agentId: a.agentId, ...(a.runId ? { runId: a.runId } : {}), ...(a.taskId ? { taskId: a.taskId } : {}), data: a }));
      safely("audit", () => deps.audit?.append(`agent:${a.agentId}`, "approval.requested", a.id, { kind: a.kind, title: a.title, runId: a.runId, taskId: a.taskId }));
      return a;
    },

    decide(id, approve, scope, via) {
      const decided = db.tx(() => {
        const cur = load(id);
        if (!cur) throw new Error(`approval ${id} not found`);
        if (cur.approval.status !== "pending") return { a: cur.approval, changed: false };
        if (cur.expiresAt <= now().toISOString()) return { a: cur.approval, changed: false, overdue: true };
        const a: Approval = { ...cur.approval, status: approve ? "approved" : "denied", scope, decidedVia: via, decidedAt: now().toISOString() };
        save(a);
        return { a, changed: true };
      });
      if ("overdue" in decided) return expire(id) ?? decided.a;
      if (decided.changed) settle(decided.a);
      return decided.a;
    },

    pending() {
      sweep();
      return db
        .all<{ json: string }>("SELECT json FROM security_approvals WHERE status = 'pending' ORDER BY created_at, id")
        .map((r) => Approval.parse(JSON.parse(r.json)));
    },

    waitFor(id, signal) {
      return new Promise<Approval>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason ?? new DOMException("aborted", "AbortError"));
        const cur = load(id);
        if (!cur) return reject(new Error(`approval ${id} not found`));
        if (cur.approval.status !== "pending") return resolve(cur.approval);
        const remaining = Date.parse(cur.expiresAt) - now().getTime();
        if (remaining <= 0) return resolve(expire(id) ?? cur.approval);

        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (): void => {
          const left = Date.parse(cur.expiresAt) - now().getTime();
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

    get(id) {
      return load(id)?.approval;
    },
    expiresAt(id) {
      return load(id)?.expiresAt;
    },
    sweep,
  };
}
