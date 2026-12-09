import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { Context } from "hono";
import type { EventBus, TeamBotEvent } from "@teambot/contracts";

export interface EventStreamOptions {
  heartbeatMs: number;
  /** Live events buffered for a slow client before the stream is closed (the client resumes from its last id). */
  maxQueue: number;
  replayPage: number;
  retryMs: number;
  shutdownSignal?: AbortSignal;
}

export const DEFAULT_STREAM_OPTIONS: EventStreamOptions = { heartbeatMs: 15_000, maxQueue: 5_000, replayPage: 500, retryMs: 2_000 };

/** Resume point: Last-Event-ID (sent by EventSource on reconnect) wins over ?since. No value = live only. */
export function resumeSeq(lastEventId: string | undefined, since: string | undefined, lastSeq: number): number {
  for (const raw of [lastEventId, since]) {
    if (raw === undefined || raw.trim() === "") continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return Math.min(n, lastSeq);
  }
  return lastSeq;
}

/** `types=a,b` (exact event types, or a prefix ending in "." such as "run.") -> filter; empty -> everything. */
export function typeFilter(raw: string | undefined): ((e: TeamBotEvent) => boolean) | undefined {
  const parts = (raw ?? "").split(",").map((t) => t.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const exact = new Set(parts.filter((t) => !t.endsWith(".")));
  const prefixes = parts.filter((t) => t.endsWith("."));
  return (e) => exact.has(e.type) || prefixes.some((p) => e.type.startsWith(p));
}

/**
 * GET /api/v1/events: replays the durable log after `since`, then streams live events in seq order.
 * Subscribing before reading the log closes the gap between replay and live; events published after the
 * subscription always have a seq above the cut, so nothing is sent twice or skipped.
 */
export function eventStream(c: Context, bus: EventBus, opts: EventStreamOptions & { types?: string; onClose?: () => void }): Response {
  const start = resumeSeq(c.req.header("last-event-id"), c.req.query("since"), bus.lastSeq());
  const wanted = typeFilter(opts.types);
  return streamSSE(c, async (stream) => {
    const queue: TeamBotEvent[] = [];
    let overflow = false;
    let wake: (() => void) | undefined;
    const poke = () => {
      const w = wake;
      wake = undefined;
      w?.();
    };
    // A subscriber that publishes while an event is being delivered makes the bus hand the newer event out first;
    // the queue is kept in seq order so clients always see the log's order.
    const unsubscribe = bus.subscribe((e) => {
      if (wanted && !wanted(e)) return;
      if (queue.length >= opts.maxQueue) overflow = true;
      else insertInOrder(queue, e);
      poke();
    });
    const onShutdown = () => poke();
    opts.shutdownSignal?.addEventListener("abort", onShutdown);
    stream.onAbort(poke);
    const done = () => stream.aborted || stream.closed || opts.shutdownSignal?.aborted === true;
    try {
      const cut = bus.lastSeq();
      await stream.write(`retry: ${opts.retryMs}\n\n`);
      let last = start;
      while (last < cut && !done()) {
        const page = bus.since(last, opts.replayPage);
        for (const e of page) {
          if (e.seq > cut) break;
          if (!wanted || wanted(e)) await send(stream, e);
          last = e.seq;
        }
        if (page.length < opts.replayPage || (page.at(-1)?.seq ?? cut) >= cut) break;
      }
      while (!done()) {
        while (queue.length > 0 && !done()) await send(stream, queue.shift()!);
        if (overflow || done()) break;
        const timedOut = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(true), opts.heartbeatMs);
          wake = () => {
            clearTimeout(t);
            resolve(false);
          };
        });
        if (timedOut && !done()) await stream.write(": ping\n\n");
      }
    } finally {
      unsubscribe();
      opts.shutdownSignal?.removeEventListener("abort", onShutdown);
      opts.onClose?.();
    }
  });
}

function insertInOrder(queue: TeamBotEvent[], e: TeamBotEvent): void {
  let i = queue.length;
  while (i > 0 && queue[i - 1]!.seq > e.seq) i--;
  queue.splice(i, 0, e);
}

function send(stream: SSEStreamingApi, e: TeamBotEvent): Promise<void> {
  return stream.writeSSE({ id: String(e.seq), data: JSON.stringify(e) });
}
