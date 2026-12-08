import { API_PREFIX } from "@teambot/contracts";
import { errorText, silentLog, type Log } from "../log.ts";

type Fetch = typeof globalThis.fetch;

export interface SseMessage {
  id?: string;
  event?: string;
  data: string;
  retry?: number;
}

/** Incremental text/event-stream parser (WHATWG rules: CR/LF/CRLF lines, comments, multi-line data). */
export function createSseParser(onMessage: (m: SseMessage) => void): { push(chunk: string): void; end(): void } {
  let buffer = "";
  let data: string[] = [];
  let id: string | undefined;
  let event: string | undefined;
  let retry: number | undefined;
  let sawCr = false;

  const dispatch = () => {
    if (data.length > 0) {
      const m: SseMessage = { data: data.join("\n") };
      if (id !== undefined) m.id = id;
      if (event !== undefined) m.event = event;
      if (retry !== undefined) m.retry = retry;
      onMessage(m);
    }
    data = [];
    event = undefined;
    retry = undefined;
  };

  const line = (l: string) => {
    if (l === "") return dispatch();
    if (l.startsWith(":")) return;
    const colon = l.indexOf(":");
    const field = colon < 0 ? l : l.slice(0, colon);
    let value = colon < 0 ? "" : l.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "event") event = value;
    else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
  };

  return {
    push(chunk) {
      let text = chunk;
      if (sawCr && text.startsWith("\n")) text = text.slice(1);
      sawCr = text.endsWith("\r");
      buffer += text;
      const parts = buffer.split(/\r\n|\r|\n/);
      buffer = parts.pop() ?? "";
      for (const p of parts) line(p);
    },
    end() {
      if (buffer !== "") line(buffer);
      buffer = "";
      dispatch();
    },
  };
}

/** The part of a TeamBotEvent the shell reads before deciding whether to look closer. */
export interface WireEvent {
  id: string;
  seq: number;
  type: string;
  at?: string;
  agentId?: string;
  taskId?: string;
  runId?: string;
  data: unknown;
}

export function parseWireEvent(text: string): WireEvent | undefined {
  try {
    const v = JSON.parse(text) as Partial<WireEvent> | null;
    if (!v || typeof v.type !== "string" || typeof v.seq !== "number" || typeof v.id !== "string") return undefined;
    return v as WireEvent;
  } catch {
    return undefined;
  }
}

export interface EventStreamDeps {
  baseUrl: string;
  token: () => Promise<string | undefined>;
  invalidateToken: () => void;
  onEvent: (e: WireEvent) => void;
  /** `resumed` is false on the first connection (live only) and true when it resumed from the last seq. */
  onConnected?: (info: { resumed: boolean }) => void;
  onDisconnected?: (reason: string) => void;
  /**
   * Event types the shell wants. Others (run.text, run.reasoning: one event per token) are dropped right after
   * parsing so a streaming reply never turns into work on the main process.
   */
  types?: ReadonlySet<string>;
  fetch?: Fetch;
  log?: Log;
  backoffMs?: readonly number[];
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface EventStream {
  start(): void;
  close(): void;
  lastSeq(): number | undefined;
  connected(): boolean;
}

export const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** Live engine events over SSE with resume (?since=<last seq>) and capped backoff between attempts. */
export function createEventStream(deps: EventStreamDeps): EventStream {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const log = deps.log ?? silentLog;
  const backoff = deps.backoffMs ?? [1_000, 2_000, 5_000, 10_000];
  const sleep = deps.sleep ?? abortableSleep;
  const ctl = new AbortController();
  let last: number | undefined;
  let isConnected = false;
  let running = false;
  let serverRetry: number | undefined;

  const once = async (): Promise<string> => {
    const token = await deps.token();
    const url = new URL(`${deps.baseUrl}${API_PREFIX}/events`);
    if (last !== undefined) url.searchParams.set("since", String(last));
    // CONTRACT-PROPOSAL: GET /events?types=a,b lets the server skip events a client does not want.
    if (deps.types) url.searchParams.set("types", [...deps.types].join(","));
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (token) headers["authorization"] = `Bearer ${token}`;
    const res = await doFetch(url, { headers, signal: ctl.signal });
    if (res.status === 401 || res.status === 403) {
      deps.invalidateToken();
      await res.body?.cancel();
      return `http ${res.status}`;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      return `http ${res.status}`;
    }
    const resumed = last !== undefined;
    isConnected = true;
    deps.onConnected?.({ resumed });
    const parser = createSseParser((m) => {
      if (m.retry !== undefined) serverRetry = m.retry;
      const e = parseWireEvent(m.data);
      if (!e) return;
      if (last === undefined || e.seq > last) last = e.seq;
      if (deps.types && !deps.types.has(e.type)) return;
      try {
        deps.onEvent(e);
      } catch (err) {
        log.error(`event handler failed for ${e.type}`, err);
      }
    });
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.end();
      return "stream ended";
    } finally {
      reader.releaseLock();
    }
  };

  const loop = async () => {
    let failures = 0;
    while (!ctl.signal.aborted) {
      let reason: string;
      try {
        reason = await once();
      } catch (err) {
        reason = errorText(err);
      }
      const established = isConnected;
      if (isConnected) {
        isConnected = false;
        deps.onDisconnected?.(reason);
      }
      if (ctl.signal.aborted) break;
      failures = established ? 0 : failures + 1;
      const delay = Math.max(serverRetry ?? 0, backoff[Math.min(failures, backoff.length - 1)] ?? 5_000);
      await sleep(delay, ctl.signal);
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      void loop();
    },
    close() {
      ctl.abort();
    },
    lastSeq: () => last,
    connected: () => isConnected,
  };
}
