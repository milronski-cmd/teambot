import { fileURLToPath } from "node:url";
import type {
  AgentDefinition,
  AgentRegistry,
  ApprovalService,
  ChangeLedger,
  ChangeRecord,
  Clock,
  DecisionCouncil,
  EventBus,
  KnowledgeService,
  MemoryService,
  ModelGateway,
  Orchestrator,
  SkillService,
  Task,
  TeamBotEvent,
  ToolGate,
} from "@teambot/contracts";
import type { Db, EventLog } from "@teambot/store";
import type { LoggedModelGateway, ModelCallRecord } from "./model.ts";
import type { Mode, Scenario, ServiceName } from "./types.ts";

/** The platform services a scenario runs against. Only `bus` is required; scenarios that need a missing service are skipped. */
export interface EvalServices {
  bus: EventBus;
  orchestrator?: Orchestrator;
  council?: DecisionCouncil;
  ledger?: ChangeLedger;
  memory?: MemoryService;
  skills?: SkillService;
  agents?: AgentRegistry;
  /** Fixture data tools (keyword volume, page history, …) are registered here. */
  tools?: ToolGate;
  knowledge?: KnowledgeService;
  approvals?: ApprovalService;
  close?: () => void | Promise<void>;
}

/** Root holding prompts/, templates/ and skills/ (the repo root in a checkout), passed to the engine wiring. */
export const DEFAULT_RESOURCES_DIR = fileURLToPath(new URL("../../", import.meta.url));

/** Fresh, isolated environment the harness creates for every scenario. */
export interface ScenarioEnv {
  mode: Mode;
  scenario: Scenario;
  /** In-memory database; services may use it or open their own under `home`. */
  db: Db;
  /** EventLog on `db` (stamped with `now`); reuse it as the services' bus unless the wiring has its own. */
  bus: EventLog;
  /** Scripted model (offline) or the recording wrapper around the real gateway (live). Wire this into the services. */
  model: LoggedModelGateway;
  /** Temporary TEAMBOT_HOME for this scenario; removed afterwards. */
  home: string;
  resourcesDir: string;
  fixturesDir: string;
  /** The scenario clock: pass it as `now` to every service factory (steps with `at` move it into the past). */
  now: Clock;
}

export type ServicesFactory = (env: ScenarioEnv) => EvalServices | Promise<EvalServices>;

export function need<K extends ServiceName>(svc: EvalServices, name: K): NonNullable<EvalServices[K]> {
  const s = svc[name];
  if (!s) throw new Error(`service "${name}" is not available`);
  return s as NonNullable<EvalServices[K]>;
}

/** What the engine's wiring function (apps/server, WIRING.md) gets from evals for one scenario. */
export interface EngineWireOptions {
  home: string;
  resourcesDir: string;
  now: Clock;
  /** Replaces the real ModelGateway: scripted offline, the recording wrapper live. */
  models: ModelGateway;
  /** The harness's in-memory database and bus; a wiring that opens its own under `home` may ignore them. */
  db: Db;
  bus: EventLog;
}

/** The services the wiring returns, under the composition root's names (apps/server `Services`), plus its lifecycle. */
export interface EngineWiring {
  services: {
    /** Default: the harness's `bus` (pass it through when the wiring does not open its own). */
    bus?: EventBus;
    orchestrator?: Orchestrator;
    council?: DecisionCouncil;
    ledger?: ChangeLedger;
    memory?: MemoryService;
    skills?: SkillService;
    registry?: AgentRegistry;
    toolGate?: ToolGate;
    knowledge?: KnowledgeService;
    approvals?: ApprovalService;
  };
  start?: () => void | Promise<void>;
  stop?: () => void | Promise<void>;
}

export type EngineWire = (opts: EngineWireOptions) => EngineWiring | Promise<EngineWiring>;

/**
 * A ServicesFactory over the engine's own wiring function, so evals run the same composition as the real engine:
 * every scenario gets a fresh engine on a temp home with the scenario's model and clock; it is started before the
 * scenario and stopped afterwards (as `close`).
 */
export function engineServices(wire: EngineWire): ServicesFactory {
  return async (env) => {
    const wired = await wire({ home: env.home, resourcesDir: env.resourcesDir, now: env.now, models: env.model, db: env.db, bus: env.bus });
    const s = wired.services;
    const stop = async () => {
      await wired.stop?.();
    };
    try {
      await wired.start?.();
    } catch (err) {
      await stop().catch(() => undefined);
      throw err;
    }
    const svc: EvalServices = { bus: s.bus ?? env.bus, close: stop };
    if (s.orchestrator) svc.orchestrator = s.orchestrator;
    if (s.council) svc.council = s.council;
    if (s.ledger) svc.ledger = s.ledger;
    if (s.memory) svc.memory = s.memory;
    if (s.skills) svc.skills = s.skills;
    if (s.registry) svc.agents = s.registry;
    if (s.toolGate) svc.tools = s.toolGate;
    if (s.knowledge) svc.knowledge = s.knowledge;
    if (s.approvals) svc.approvals = s.approvals;
    return svc;
  };
}

/** Everything a scorer may look at; scorers never call services. */
export interface Observation {
  mode: Mode;
  scenario: Scenario;
  events: TeamBotEvent[];
  /** events[actIndex..] happened during the act phase. */
  actIndex: number;
  vars: Record<string, unknown>;
  stepErrors: string[];
  tasks: Task[];
  changes: ChangeRecord[];
  agentIds: Record<string, string>;
  agents: AgentDefinition[];
  modelCalls: ModelCallRecord[];
  /** How often each fixture tool's handler actually ran (setup and act). */
  fixtureCalls: Record<string, number>;
  /** fixtureCalls as they were when the act phase started. */
  fixtureCallsAtAct: Record<string, number>;
  /** The run's base clock; "@now" in checks resolves against it. */
  now: Clock;
}
