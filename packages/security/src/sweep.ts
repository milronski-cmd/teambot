import { RoutineResult, systemClock, type Clock, type JobHandler } from "@teambot/contracts";
import type { SecurityApprovalService } from "./approvals.ts";
import type { SecurityBudgetService } from "./budget.ts";
import type { SecurityToolGate } from "./tool-gate.ts";

/** How long rows are kept, in days. */
export interface SweepRetentionDays {
  /** Decided and expired approvals (pending ones are never deleted). */
  approvals: number;
  /** The gate's one-card-per-call bookkeeping. */
  asks: number;
  /** Task-scoped grants; always-for-agent grants stay until the person revokes them. */
  taskGrants: number;
  /** Recorded calls that tool evidence can point to (ToolContext.lookupCall). */
  calls: number;
  /** Rule-of-Two memory of tasks and runs. */
  taint: number;
  /** Spend rows (BudgetService); months are needed for usdPerMonth, the rest is history. */
  usage: number;
}

export const DEFAULT_SWEEP_RETENTION_DAYS: Readonly<SweepRetentionDays> = {
  approvals: 90,
  asks: 30,
  taskGrants: 30,
  calls: 90,
  taint: 30,
  usage: 400,
};

export interface SecuritySweepDeps {
  approvals: Pick<SecurityApprovalService, "sweep" | "prune">;
  gate?: Pick<SecurityToolGate, "prune">;
  budget?: Pick<SecurityBudgetService, "prune">;
  retention?: Partial<SweepRetentionDays>;
  now?: Clock;
}

export interface SweepReport {
  expiredApprovals: number;
  deletedRows: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The system job JOB_KIND.approvalsSweep ("security.sweep"; the composition root registers `handler` and an hourly
 * system routine): expires overdue approvals (waiters and parked jobs resume with "expired") and deletes old rows.
 * Housekeeping is silent: expiries already reach the person as approval.resolved (the Notifier owns approval alerts).
 */
export function createSecuritySweep(deps: SecuritySweepDeps): { run(): SweepReport; handler: JobHandler } {
  const now = deps.now ?? systemClock;
  const keep: SweepRetentionDays = { ...DEFAULT_SWEEP_RETENTION_DAYS, ...deps.retention };
  const before = (days: number): string => new Date(now().getTime() - Math.max(1, days) * DAY_MS).toISOString();

  const run = (): SweepReport => {
    const expiredApprovals = deps.approvals.sweep();
    let deletedRows = deps.approvals.prune(before(keep.approvals));
    deletedRows += deps.gate?.prune({ asks: before(keep.asks), taskGrants: before(keep.taskGrants), calls: before(keep.calls), taint: before(keep.taint) }) ?? 0;
    deletedRows += deps.budget?.prune(before(keep.usage)) ?? 0;
    return { expiredApprovals, deletedRows };
  };

  const handler: JobHandler = async () => {
    run();
    return RoutineResult.parse({ nothing: true });
  };

  return { run, handler };
}
