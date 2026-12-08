import { z } from "zod";
import { HostControl, ToolCall } from "@teambot/contracts";
import type { WireEvent } from "./engine/events.ts";

/**
 * CONTRACT-PROPOSAL: add ev("host.control", HostControl) to TeamBotEvent; packages/computer publishes it from
 * HostControl's onChange. Until then the tracker derives the state from computer_* tool calls (the tools that
 * act on the user's own screen), which end with their run or after `holdMs` without another call.
 */
export const HOST_CONTROL_EVENT = "host.control";
const HostControlData = HostControl.extend({ queue: z.array(z.string()).optional() });

/** computer_* tools that only read the screen; every other computer_* tool counts as operating the PC. */
export const HOST_READ_TOOLS: ReadonlySet<string> = new Set(["computer_screenshot", "computer_accessibility_tree"]);
export const isHostTool = (toolId: string): boolean => toolId.startsWith("computer_");

export type PcControlMode = "operate" | "view";

export interface PcControlState {
  active: boolean;
  agentId?: string;
  mode?: PcControlMode;
  since?: string;
}

interface Holder {
  agentId: string;
  runId?: string;
  mode: PcControlMode;
  since: string;
  lastAt: number;
  /** Set by host.control: stays until the engine says the host is free. */
  sticky: boolean;
}

export interface PcControlTrackerDeps {
  holdMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PcControlTracker {
  apply(e: WireEvent): void;
  state(): PcControlState;
  clear(): void;
  onChange(listener: (s: PcControlState) => void): () => void;
  dispose(): void;
}

export const PC_CONTROL_EVENT_TYPES = ["run.tool.call", "run.finished", "agent.status", HOST_CONTROL_EVENT] as const;

export function createPcControlTracker(deps: PcControlTrackerDeps = {}): PcControlTracker {
  const holdMs = deps.holdMs ?? 20_000;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const holders = new Map<string, Holder>();
  const listeners = new Set<(s: PcControlState) => void>();
  let timer: unknown;
  let shown = "";

  const state = (): PcControlState => {
    let pick: Holder | undefined;
    for (const h of holders.values()) {
      if (!pick || (h.mode === "operate" && pick.mode === "view") || (h.mode === pick.mode && h.lastAt > pick.lastAt)) pick = h;
    }
    return pick ? { active: true, agentId: pick.agentId, mode: pick.mode, since: pick.since } : { active: false };
  };

  const changed = () => {
    schedule();
    const s = state();
    const key = JSON.stringify(s);
    if (key === shown) return;
    shown = key;
    for (const l of listeners) l(s);
  };

  const expire = () => {
    timer = undefined;
    const t = now();
    for (const [id, h] of holders) if (!h.sticky && t - h.lastAt >= holdMs) holders.delete(id);
    changed();
  };

  function schedule() {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
    }
    let next: number | undefined;
    for (const h of holders.values()) if (!h.sticky) next = Math.min(next ?? Infinity, h.lastAt + holdMs);
    if (next !== undefined) timer = setTimer(expire, Math.max(0, next - now()));
  }

  return {
    apply(e) {
      if (e.type === "run.tool.call") {
        const call = ToolCall.safeParse(e.data);
        if (!call.success || !isHostTool(call.data.toolId)) return;
        const mode: PcControlMode = HOST_READ_TOOLS.has(call.data.toolId) ? "view" : "operate";
        const prev = holders.get(call.data.agentId);
        holders.set(call.data.agentId, {
          agentId: call.data.agentId,
          runId: call.data.runId,
          mode: prev?.mode === "operate" && prev.runId === call.data.runId ? "operate" : mode,
          since: prev?.since ?? call.data.at,
          lastAt: now(),
          sticky: prev?.sticky ?? false,
        });
        return changed();
      }
      if (e.type === "run.finished") {
        const runId = e.runId ?? (e.data as { id?: string } | undefined)?.id;
        let hit = false;
        for (const [id, h] of holders) if (!h.sticky && h.runId === runId) hit = holders.delete(id);
        if (hit) changed();
        return;
      }
      if (e.type === "agent.status") {
        const s = e.data as { agentId?: string; state?: string } | undefined;
        if (!s?.agentId || s.state === "working") return;
        const h = holders.get(s.agentId);
        if (h && !h.sticky) {
          holders.delete(s.agentId);
          changed();
        }
        return;
      }
      if (e.type === HOST_CONTROL_EVENT) {
        const parsed = HostControlData.safeParse(e.data);
        if (!parsed.success) return;
        const hc = parsed.data;
        if (hc.state === "free" || !hc.agentId) {
          holders.clear();
        } else {
          const prev = holders.get(hc.agentId);
          holders.clear();
          holders.set(hc.agentId, {
            agentId: hc.agentId,
            mode: "operate",
            since: hc.since ?? prev?.since ?? new Date(now()).toISOString(),
            lastAt: now(),
            sticky: true,
          });
        }
        changed();
      }
    },
    state,
    clear() {
      holders.clear();
      changed();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      listeners.clear();
    },
  };
}
