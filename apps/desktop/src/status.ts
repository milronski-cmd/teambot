import { AgentStatus, Approval } from "@teambot/contracts";
import type { WireEvent } from "./engine/events.ts";
import type { EngineState } from "./engine/supervisor.ts";
import { PC_FREE, type PcControlState } from "./pc-control.ts";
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

export const STATUS_EVENT_TYPES = ["agent.status", "agent.updated", "agent.removed", "approval.requested", "approval.resolved"] as const;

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
  /**
   * Snapshot (GET /agents, /approvals) requested when the stream's last seq was `asOfSeq`. Agents and approvals an
   * event touched after that keep the event's state: the stream delivers anything newer, a stale snapshot never.
   */
  seed(input: { agents?: { agent: { id: string; name: string }; status: AgentStatus }[]; approvals?: Approval[] }, asOfSeq?: number): void;
  apply(e: WireEvent): void;
  agentName(id: string | undefined): string;
  view(): StatusView;
  onChange(listener: (v: StatusView) => void): () => void;
  /** Emits the pending view now (tests, shutdown). */
  flush(): void;
  /** Emits the view even when nothing but the language changed. */
  refresh(): void;
}

/** Why the engine is not running, in the user's language where the reason is known; `sentence` capitalises it. */
export function engineFailureText(t: Translate, s: Extract<EngineState, { kind: "failed" }>, opts: { sentence?: boolean } = {}): string {
  const text = s.reason === "port-in-use" ? t("status.engine.portInUse", { port: s.port ?? "?" }) : s.reason === "already-running" ? t("status.engine.alreadyRunning") : s.detail;
  return opts.sentence && s.reason ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function engineLine(t: Translate, s: EngineState): string | undefined {
  switch (s.kind) {
    case "idle":
    case "starting":
      return t("status.engine.starting");
    case "restarting":
      return t("status.engine.restarting");
    case "failed":
      return t("status.engine.failed", { detail: engineFailureText(t, s) });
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
  /** Seq of the last event per entity ("agent:<id>", "approval:<id>"), for seed(). */
  const touched = new Map<string, number>();
  const listeners = new Set<(v: StatusView) => void>();
  let engine: EngineState = { kind: "idle" };
  let connected = false;
  let pc: PcControlState = PC_FREE;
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
      return { ...base, level: "pc-control", line: t(pc.state === "waiting-for-idle" ? "status.pcWaiting" : "status.pcControl", { agent: name }), pcAgentName: name };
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
    seed(input, asOfSeq = Number.POSITIVE_INFINITY) {
      const newer = (key: string) => (touched.get(key) ?? -1) > asOfSeq;
      if (input.agents) {
        const inSnapshot = new Set<string>();
        for (const { agent, status } of input.agents) {
          inSnapshot.add(agent.id);
          names.set(agent.id, agent.name);
          if (!newer(`agent:${agent.id}`)) agents.set(agent.id, status.state);
        }
        for (const id of [...agents.keys()]) if (!inSnapshot.has(id) && !newer(`agent:${id}`)) agents.delete(id);
      }
      if (input.approvals) {
        const inSnapshot = new Set<string>();
        for (const a of input.approvals) {
          if (a.status !== "pending") continue;
          inSnapshot.add(a.id);
          if (!newer(`approval:${a.id}`)) pending.set(a.id, a);
        }
        for (const id of [...pending.keys()]) if (!inSnapshot.has(id) && !newer(`approval:${id}`)) pending.delete(id);
      }
      for (const [key, seq] of touched) if (seq <= asOfSeq) touched.delete(key);
      changed();
    },
    apply(e) {
      const touch = (key: string) => touched.set(key, Math.max(e.seq, touched.get(key) ?? -1));
      switch (e.type) {
        case "agent.status": {
          const s = AgentStatus.safeParse(e.data);
          if (!s.success) return;
          agents.set(s.data.agentId, s.data.state);
          touch(`agent:${s.data.agentId}`);
          break;
        }
        case "agent.updated": {
          const a = e.data as { id?: unknown; name?: unknown } | undefined;
          if (typeof a?.id === "string" && typeof a.name === "string") names.set(a.id, a.name);
          break;
        }
        case "agent.removed": {
          const id = (e.data as { agentId?: unknown } | undefined)?.agentId;
          if (typeof id !== "string") return;
          agents.delete(id);
          touch(`agent:${id}`);
          break;
        }
        case "approval.requested": {
          const a = Approval.safeParse(e.data);
          if (!a.success) return;
          if (a.data.status === "pending") pending.set(a.data.id, a.data);
          touch(`approval:${a.data.id}`);
          break;
        }
        case "approval.resolved": {
          const id = (e.data as { id?: unknown } | undefined)?.id;
          if (typeof id !== "string") return;
          pending.delete(id);
          touch(`approval:${id}`);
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
    refresh() {
      lastKey = "";
      changed(true);
    },
  };
}
