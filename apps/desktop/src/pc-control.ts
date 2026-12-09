import { HostControl } from "@teambot/contracts";
import type { WireEvent } from "./engine/events.ts";

export const HOST_CONTROL_EVENT = "host.control";
export const PC_CONTROL_EVENT_TYPES = [HOST_CONTROL_EVENT] as const;

/** What the indicator shows: HostControl as the computer package publishes it (host.control, GET /host). */
export interface PcControlState {
  /** An agent has mouse and keyboard (in-use) or takes them as soon as the user is idle (waiting-for-idle). */
  active: boolean;
  state: HostControl["state"];
  agentId?: string;
  since?: string;
  /** Agents waiting for their turn, first in line first. */
  queue: string[];
  /** After an emergency stop: host input stays blocked until then (or until allowed in the dashboard). */
  stoppedUntil?: string;
}

export const PC_FREE: PcControlState = { active: false, state: "free", queue: [] };

export function pcStateOf(hc: HostControl): PcControlState {
  const active = hc.state !== "free" && hc.agentId !== undefined;
  const s: PcControlState = { active, state: active ? hc.state : "free", queue: hc.queue };
  if (active && hc.agentId) s.agentId = hc.agentId;
  if (active && hc.since) s.since = hc.since;
  if (hc.stoppedUntil) s.stoppedUntil = hc.stoppedUntil;
  return s;
}

export interface PcControlTracker {
  apply(e: WireEvent): void;
  /**
   * Snapshot from GET /host, requested when the stream's last seq was `asOfSeq`. A host.control event received
   * after that is at least as new, so the snapshot is ignored then.
   */
  seed(hc: HostControl, asOfSeq: number): void;
  /** The engine's own answer to POST /host/stop: newer than anything received so far. */
  set(hc: HostControl): void;
  state(): PcControlState;
  /** Engine gone: nobody can be operating the PC through it. */
  clear(): void;
  onChange(listener: (s: PcControlState) => void): () => void;
  dispose(): void;
}

/** The engine is the only source: the shell no longer infers PC control from tool calls. */
export function createPcControlTracker(): PcControlTracker {
  const listeners = new Set<(s: PcControlState) => void>();
  let current: PcControlState = PC_FREE;
  let lastEventSeq = -1;
  let shown = JSON.stringify(PC_FREE);

  const put = (s: PcControlState) => {
    current = s;
    const key = JSON.stringify(s);
    if (key === shown) return;
    shown = key;
    for (const l of listeners) l(s);
  };

  return {
    apply(e) {
      if (e.type !== HOST_CONTROL_EVENT) return;
      const parsed = HostControl.safeParse(e.data);
      if (!parsed.success) return;
      if (e.seq > lastEventSeq) lastEventSeq = e.seq;
      put(pcStateOf(parsed.data));
    },
    seed(hc, asOfSeq) {
      if (lastEventSeq > asOfSeq) return;
      put(pcStateOf(hc));
    },
    set(hc) {
      put(pcStateOf(hc));
    },
    state: () => current,
    clear() {
      put(PC_FREE);
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      listeners.clear();
    },
  };
}
