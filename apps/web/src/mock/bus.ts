import { newId, type EventBus, type NewEvent, type TeamBotEvent, type TeamBotEventType } from "@teambot/contracts";
import { createFanout, type ConnectionState, type LiveEvents } from "../live/events.ts";

/** In-memory EventBus (the contract the server's EventLog implements), with the same persistence rule for deltas. */
export class MemoryBus implements EventBus {
  private log: TeamBotEvent[] = [];
  private seq = 0;
  private fan = createFanout();
  private clock: () => Date;

  constructor(clock: () => Date = () => new Date()) {
    this.clock = clock;
  }

  publish<T extends TeamBotEventType>(event: NewEvent<T>): TeamBotEvent {
    const e = { ...event, id: newId("evt"), seq: ++this.seq, at: this.clock().toISOString() } as TeamBotEvent;
    if (e.type !== "run.text" && e.type !== "run.reasoning") this.log.push(e);
    this.fan.emit(e);
    return e;
  }

  subscribe(handler: (e: TeamBotEvent) => void, filter?: (e: TeamBotEvent) => boolean): () => void {
    return this.fan.subscribe(handler, filter);
  }

  since(seq: number, limit = 1000): TeamBotEvent[] {
    return this.log.filter((e) => e.seq > seq).slice(0, limit);
  }

  forRun(runId: string): TeamBotEvent[] {
    return this.log.filter((e) => e.runId === runId);
  }

  lastSeq(): number {
    return this.seq;
  }
}

/** LiveEvents over a MemoryBus: always "live", no network. */
export function memoryLiveEvents(bus: MemoryBus, hooks: { onStart?: () => void; onStop?: () => void } = {}): LiveEvents {
  const fan = createFanout();
  let state: ConnectionState = "stopped";
  return {
    subscribe: (fn, filter) => bus.subscribe(fn, filter),
    lastSeq: () => bus.lastSeq(),
    state: () => state,
    onState: fan.onState,
    onResync: fan.onResync,
    start() {
      if (state === "live") return;
      state = "live";
      fan.setState(state);
      hooks.onStart?.();
    },
    stop() {
      state = "stopped";
      fan.setState(state);
      hooks.onStop?.();
    },
  };
}
