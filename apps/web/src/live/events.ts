import { API_PREFIX, LiveRoutes, TeamBotEvent, type EventBus, type TeamBotEventType } from "@teambot/contracts";
import { createSseParser } from "./sse-parser.ts";

export type ConnectionState = "connecting" | "live" | "reconnecting" | "stopped";

/**
 * Why cached reads may have missed events:
 *  - "connected": the first connection is live-only, so anything published between a page's first reads and the
 *    stream going live was not delivered; reads that started before that moment must be refetched.
 *  - "reconnected": persisted events are replayed from `?since=`, but streamed text deltas (run.text, run.reasoning)
 *    are not persisted, so open replies may have lost a piece.
 */
export type ResyncReason = "connected" | "reconnected";

/** The dashboard's view of the server's event bus: the subscribe side of the EventBus contract, plus connection state. */
export interface LiveEvents extends Pick<EventBus, "subscribe" | "lastSeq"> {
  state(): ConnectionState;
  onState(fn: (s: ConnectionState) => void): () => void;
  onResync(fn: (reason: ResyncReason) => void): () => void;
  start(): void;
  stop(): void;
}

type Handler = { fn: (e: TeamBotEvent) => void; filter?: (e: TeamBotEvent) => boolean };

/** Shared fan-out used by the SSE client and the mock layer. */
export function createFanout() {
  const handlers = new Set<Handler>();
  const stateFns = new Set<(s: ConnectionState) => void>();
  const resyncFns = new Set<(reason: ResyncReason) => void>();
  return {
    subscribe(fn: (e: TeamBotEvent) => void, filter?: (e: TeamBotEvent) => boolean) {
      const h: Handler = filter ? { fn, filter } : { fn };
      handlers.add(h);
      return () => {
        handlers.delete(h);
      };
    },
    emit(e: TeamBotEvent) {
      for (const h of Array.from(handlers)) {
        if (h.filter && !h.filter(e)) continue;
        try {
          h.fn(e);
        } catch (err) {
          console.error("[live] handler failed", err);
        }
      }
    },
    onState(fn: (s: ConnectionState) => void) {
      stateFns.add(fn);
      return () => {
        stateFns.delete(fn);
      };
    },
    setState(s: ConnectionState) {
      for (const fn of Array.from(stateFns)) fn(s);
    },
    onResync(fn: (reason: ResyncReason) => void) {
      resyncFns.add(fn);
      return () => {
        resyncFns.delete(fn);
      };
    },
    resync(reason: ResyncReason) {
      for (const fn of Array.from(resyncFns)) fn(reason);
    },
  };
}

export interface SseEventsDeps {
  baseUrl?: string;
  token?: string | (() => string | undefined);
  fetch?: typeof fetch;
  /**
   * Resume point (`?since=`; 0 replays the whole log). Without it the first connection is live-only and reports
   * resync "connected"; every reconnect resumes from the last seq seen and reports "reconnected".
   */
  since?: number;
  /** Server-side filter (`?types=`) for a view that needs only a few event types. Default: every type. */
  types?: readonly TeamBotEventType[];
  /** Reconnect backoff bounds in ms. */
  minRetryMs?: number;
  maxRetryMs?: number;
  /** Validate each event against the contract schema (drops invalid ones). Default true. */
  validate?: boolean;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });

/**
 * SSE client over fetch (so it can send the Authorization header, which EventSource cannot). Reconnects with
 * exponential backoff and resumes from the last seen seq with `?since=`; duplicates are dropped by seq. Events of
 * types outside `types` are dropped client-side too, in case a server ignores the filter.
 */
export function createSseEvents(deps: SseEventsDeps = {}): LiveEvents {
  const fan = createFanout();
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (deps.baseUrl ?? "").replace(/\/$/, "");
  const minRetry = deps.minRetryMs ?? 1000;
  const maxRetry = deps.maxRetryMs ?? 15000;
  const sleep = deps.sleep ?? defaultSleep;
  const validate = deps.validate ?? true;
  const types = deps.types?.length ? deps.types.join(",") : undefined;
  const wanted = deps.types?.length ? new Set<string>(deps.types) : undefined;
  let lastSeq = deps.since ?? 0;
  let resumable = deps.since !== undefined;
  let state: ConnectionState = "stopped";
  let controller: AbortController | null = null;

  const setState = (s: ConnectionState) => {
    if (s === state) return;
    state = s;
    fan.setState(s);
  };

  const deliver = (data: string) => {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    let e: TeamBotEvent;
    if (validate) {
      const parsed = TeamBotEvent.safeParse(raw);
      if (!parsed.success) return;
      e = parsed.data;
    } else e = raw as TeamBotEvent;
    if (e.seq <= lastSeq) return;
    lastSeq = e.seq;
    resumable = true;
    // seq is global: an unwanted type still moves the resume point, it is just not delivered.
    if (wanted && !wanted.has(e.type)) return;
    fan.emit(e);
  };

  async function loop(signal: AbortSignal) {
    let attempt = 0;
    let connectedBefore = false;
    while (!signal.aborted) {
      setState(connectedBefore || attempt > 0 ? "reconnecting" : "connecting");
      try {
        const headers: Record<string, string> = { accept: "text/event-stream" };
        const token = typeof deps.token === "function" ? deps.token() : deps.token;
        if (token) headers.authorization = `Bearer ${token}`;
        const qs = new URLSearchParams();
        if (resumable) qs.set("since", String(lastSeq));
        if (types) qs.set("types", types);
        const query = qs.toString();
        const res = await doFetch(`${base}${API_PREFIX}${LiveRoutes.events.path}${query ? `?${query}` : ""}`, { headers, signal, credentials: "same-origin" });
        if (!res.ok || !res.body) throw new Error(`events: ${res.status}`);
        setState("live");
        if (connectedBefore) fan.resync("reconnected");
        else if (!resumable) fan.resync("connected");
        connectedBefore = true;
        attempt = 0;
        const parser = createSseParser((m) => deliver(m.data));
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.push(value);
        }
        parser.end();
      } catch {
        if (signal.aborted) break;
      }
      if (signal.aborted) break;
      setState("reconnecting");
      const wait = Math.min(maxRetry, minRetry * 2 ** attempt);
      attempt++;
      await sleep(wait, signal);
    }
  }

  return {
    subscribe: fan.subscribe,
    lastSeq: () => lastSeq,
    state: () => state,
    onState: fan.onState,
    onResync: fan.onResync,
    start() {
      if (controller) return;
      controller = new AbortController();
      void loop(controller.signal);
    },
    stop() {
      controller?.abort();
      controller = null;
      setState("stopped");
    },
  };
}
