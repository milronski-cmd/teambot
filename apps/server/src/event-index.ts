import { Critique, Proposal, Run, type TeamBotEvent } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { EventIndex } from "./services.ts";

// CONTRACT-PROPOSAL: these read-only queries belong in @teambot/store's EventLog (it owns the `events`
// table). They live here until integration moves them; the server only reads, never writes, that table.

const RUN_TYPES = "('run.started','run.finished')";
const runIdExpr = "COALESCE(run_id, json_extract(json, '$.data.id'))";

export function createEventIndex(deps: { db: Db }): EventIndex {
  const { db } = deps;
  const rows = (sql: string, params: (string | number)[] = []) => db.all<{ json: string }>(sql, params).map((r) => JSON.parse(r.json) as TeamBotEvent);
  const runOf = (e: TeamBotEvent | undefined): Run | undefined => (e && (e.type === "run.started" || e.type === "run.finished") ? Run.parse(e.data) : undefined);

  const latestPerRun = (events: TeamBotEvent[]): Run[] => {
    const byId = new Map<string, Run>();
    for (const e of events) {
      const r = runOf(e);
      if (r) byId.set(r.id, r);
    }
    return [...byId.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  };

  return {
    run(runId) {
      const indexed = rows(`SELECT json FROM events WHERE run_id = ? AND +type IN ${RUN_TYPES} ORDER BY seq DESC LIMIT 1`, [runId])[0];
      return runOf(indexed ?? rows(`SELECT json FROM events WHERE type IN ${RUN_TYPES} AND run_id IS NULL AND json_extract(json, '$.data.id') = ? ORDER BY seq DESC LIMIT 1`, [runId])[0]);
    },
    runEvents(runId, limit = 5000) {
      return rows("SELECT json FROM events WHERE run_id = ? ORDER BY seq LIMIT ?", [runId, limit]);
    },
    runsForTask(taskId) {
      return latestPerRun(rows(`SELECT json FROM events WHERE type IN ${RUN_TYPES} AND (task_id = ? OR (task_id IS NULL AND json_extract(json, '$.data.taskId') = ?)) ORDER BY seq`, [taskId, taskId]));
    },
    activeRuns() {
      // One pass over the run events, grouped per run: a nested NOT EXISTS is quadratic and froze the
      // kill switch on a log with a few thousand runs.
      return rows(
        `SELECT json FROM events WHERE seq IN (
           SELECT MAX(seq) FROM events WHERE type IN ${RUN_TYPES}
           GROUP BY ${runIdExpr} HAVING SUM(type = 'run.finished') = 0)
         ORDER BY seq`,
      )
        .map(runOf)
        .filter((r): r is Run => r !== undefined);
    },
    proposal(proposalId) {
      const e = rows("SELECT json FROM events WHERE type = 'decision.proposed' AND json_extract(json, '$.data.id') = ? ORDER BY seq DESC LIMIT 1", [proposalId])[0];
      return e?.type === "decision.proposed" ? Proposal.parse(e.data) : undefined;
    },
    critique(proposalId) {
      const e = rows("SELECT json FROM events WHERE type = 'decision.critiqued' AND json_extract(json, '$.data.proposalId') = ? ORDER BY seq DESC LIMIT 1", [proposalId])[0];
      return e?.type === "decision.critiqued" ? Critique.parse(e.data) : undefined;
    },
  };
}
