import { AgentStatus, Approval } from "@teambot/contracts";
import type { WireEvent } from "./engine/events.ts";
import type { EngineState } from "./engine/supervisor.ts";
import type { PcControlState } from "./pc-control.ts";
import type { Translate } from "./i18n.ts";

export type TrayLevel = "off" | "idle" | "working" | "needs-you" | "pc-control" | "error";

export interface StatusView {
  level: TrayLevel;
  /** One line for the tooltip and the first (disabled) menu item. */
  line: string;
  working: number;
  waiting: number;
  engine: EngineState;
  connected: boolean;
  pc: PcControlState;
  pcAgentName?: string;
  ownEngine: boolean;
}

export const STATUS_EVENT_TYPES = ["agent.status", "agent.updated", "approval.requested", "approval.resolved"] as const;

const WORKING_STATES: ReadonlySet<string> = new Set(["working"]);
const WAITING_STATES: ReadonlySet<string> = new Set(["waiting-user"]);

export interface StatusModelDeps {
  t: Translate;
  /** Coalesces bursts of changes into one view update (no work per event). Default 500 ms. */
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface StatusModel {
  setEngine(s: EngineState): void;
  setConnected(c: boolean): void;
  setPc(s: PcControlState): void;
  seed(input: { agents?: { agent: { id: string; name: string }; status: AgentStatus }[]; approvals?: Approval[] }): void;
  apply(e: WireEvent): void;
  agentName(id: string | undefined): string;
  view(): StatusView;
  onChange(listener: (v: StatusView) => void): () => void;
  /** Emits the pending view now (tests, shutdown). */
  flush(): void;
}

export function engineLine(t: Translate, s: EngineState): string | undefined {
  switch (s.kind) {
    case "idle":
    case "starting":
      return t("status.engine.starting");
    case "restarting":
      return t("status.engine.restarting");
    case "failed":
      return t("status.engine.failed", { detail: s.detail });
    case "stopped":
      return t("status.engine.stopped");
    case "running":
      return undefined;
  }
}

export function createStatusModel(deps: StatusModelDeps): StatusModel {
  const t = deps.t;
  const debounceMs = deps.debounceMs ?? 500;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const names = new Map<string, string>();
  const agents = new Map<string, string>();
  const pending = new Map<string, Approval>();
  const listeners = new Set<(v: StatusView) => void>();
  let engine: EngineState = { kind: "idle" };
  let connected = false;
  let pc: PcControlState = { active: false };
  let timer: unknown;
  let lastKey = "";

  const agentName = (id: string | undefined) => (id && names.get(id)) || t("agent.unknown");

  const view = (): StatusView => {
    const working = [...agents.values()].filter((s) => WORKING_STATES.has(s)).length;
    const waitingAgents = [...agents.values()].filter((s) => WAITING_STATES.has(s)).length;
    const waiting = pending.size + waitingAgents;
    const ownEngine = engine.kind === "running" && engine.mode === "own";
    const base = { working, waiting, engine, connected, pc, ownEngine };
    const engineText = engineLine(t, engine);
    if (engineText !== undefined) {
      return { ...base, level: engine.kind === "failed" ? "error" : "off", line: engineText };
    }
    if (!connected) return { ...base, level: "off", line: t("status.disconnected") };
    if (pc.active) {
      const name = agentName(pc.agentId);
      return { ...base, level: "pc-control", line: t(pc.mode === "view" ? "status.pcView" : "status.pcControl", { agent: name }), pcAgentName: name };
    }
    const parts: string[] = [];
    if (waiting > 0) parts.push(t("status.waiting", { count: waiting }));
    if (working > 0) parts.push(t("status.working", { count: working }));
    const level: TrayLevel = waiting > 0 ? "needs-you" : working > 0 ? "working" : "idle";
    return { ...base, level, line: parts.length ? parts.join(" · ") : t("status.idle") };
  };

  const emit = () => {
    timer = undefined;
    const v = view();
    const key = JSON.stringify([v.level, v.line, v.working, v.waiting, v.ownEngine, v.engine.kind, v.pc]);
    if (key === lastKey) return;
    lastKey = key;
    for (const l of listeners) l(v);
  };

  const changed = (immediate = false) => {
    if (immediate) {
      if (timer !== undefined) clearTimer(timer);
      emit();
      return;
    }
    if (timer === undefined) timer = setTimer(emit, debounceMs);
  };

  return {
    setEngine(s) {
      engine = s;
      changed(true);
    },
    setConnected(c) {
      connected = c;
      changed(true);
    },
    setPc(s) {
      pc = s;
      changed(true);
    },
    seed(input) {
      if (input.agents) {
        agents.clear();
        for (const { agent, status } of input.agents) {
          names.set(agent.id, agent.name);
          agents.set(agent.id, status.state);
        }
      }
      if (input.approvals) {
        pending.clear();
        for (const a of input.approvals) if (a.status === "pending") pending.set(a.id, a);
      }
      changed();
    },
    apply(e) {
      switch (e.type) {
        case "agent.status": {
          const s = AgentStatus.safeParse(e.data);
          if (s.success) agents.set(s.data.agentId, s.data.state);
          break;
        }
        case "agent.updated": {
          const a = e.data as { id?: unknown; name?: unknown } | undefined;
          if (typeof a?.id === "string" && typeof a.name === "string") names.set(a.id, a.name);
          break;
        }
        case "approval.requested": {
          const a = Approval.safeParse(e.data);
          if (a.success && a.data.status === "pending") pending.set(a.data.id, a.data);
          break;
        }
        case "approval.resolved": {
          const id = (e.data as { id?: unknown } | undefined)?.id;
          if (typeof id === "string") pending.delete(id);
          break;
        }
        default:
          return;
      }
      changed();
    },
    agentName,
    view,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    flush() {
      if (timer !== undefined) clearTimer(timer);
      emit();
    },
  };
}
