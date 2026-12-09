import { newId, systemClock, TeamBotEvent, type Clock, type EventBus, type NewEvent, type TeamBotEventType } from "@teambot/contracts";
import type { Db } from "./db.ts";

/** Durable event log + in-process pub/sub. Implements the EventBus contract. */
export class EventLog implements EventBus {
  private handlers = new Set<{ fn: (e: TeamBotEvent) => void; filter?: (e: TeamBotEvent) => boolean }>();
  private seq: number;
  private db: Db;
  private opts: { validate?: boolean };
  private now: Clock;

  /** now: the injectable clock for event timestamps (evals backdate with it); default the system clock. */
  constructor(db: Db, opts: { validate?: boolean; now?: Clock } = {}) {
    this.db = db;
    this.opts = opts;
    this.now = opts.now ?? systemClock;
    db.migrate("events", [
      `CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, type TEXT NOT NULL, at TEXT NOT NULL,
        agent_id TEXT, task_id TEXT, run_id TEXT, json TEXT NOT NULL);
       CREATE INDEX events_run ON events(run_id); CREATE INDEX events_task ON events(task_id);
       CREATE INDEX events_type ON events(type);`,
    ]);
    this.seq = db.get<{ s: number | null }>("SELECT MAX(seq) AS s FROM events")?.s ?? 0;
  }

  publish<T extends TeamBotEventType>(event: NewEvent<T>): TeamBotEvent {
    const full = { ...event, id: newId("evt"), seq: ++this.seq, at: this.now().toISOString() } as TeamBotEvent;
    const e = this.opts.validate === false ? full : TeamBotEvent.parse(full);
    // Streaming deltas are high-volume; they are delivered live but not persisted.
    if (e.type !== "run.text" && e.type !== "run.reasoning") {
      this.db.run(
        "INSERT INTO events (seq, id, type, at, agent_id, task_id, run_id, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [e.seq, e.id, e.type, e.at, e.agentId ?? null, e.taskId ?? null, e.runId ?? null, JSON.stringify(e)],
      );
    }
    for (const h of this.handlers) {
      if (h.filter && !h.filter(e)) continue;
      try {
        h.fn(e);
      } catch (err) {
        console.error("[events] handler failed", err);
      }
    }
    return e;
  }

  subscribe(fn: (e: TeamBotEvent) => void, filter?: (e: TeamBotEvent) => boolean): () => void {
    const h = filter ? { fn, filter } : { fn };
    this.handlers.add(h);
    return () => this.handlers.delete(h);
  }

  since(seq: number, limit = 1000): TeamBotEvent[] {
    return this.db
      .all<{ json: string }>("SELECT json FROM events WHERE seq > ? ORDER BY seq LIMIT ?", [seq, limit])
      .map((r) => JSON.parse(r.json) as TeamBotEvent);
  }

  forRun(runId: string): TeamBotEvent[] {
    return this.db.all<{ json: string }>("SELECT json FROM events WHERE run_id = ? ORDER BY seq", [runId]).map((r) => JSON.parse(r.json) as TeamBotEvent);
  }

  lastSeq(): number {
    return this.seq;
  }
}
