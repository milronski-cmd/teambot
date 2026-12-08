import type {
  AgentDefinition,
  AgentRegistry,
  ChangeLedger,
  ChangeRecord,
  DecisionCouncil,
  EventBus,
  MemoryService,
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
  close?: () => void | Promise<void>;
}

/** Fresh, isolated environment the harness creates for every scenario. */
export interface ScenarioEnv {
  mode: Mode;
  scenario: Scenario;
  /** In-memory database; services may use it or open their own under `home`. */
  db: Db;
  /** EventLog on `db`; reuse it as the services' bus unless the wiring has its own. */
  bus: EventLog;
  /** Scripted model (offline) or the recording wrapper around the real gateway (live). Wire this into the services. */
  model: LoggedModelGateway;
  /** Temporary TEAMBOT_HOME for this scenario; removed afterwards. */
  home: string;
  fixturesDir: string;
  now: () => Date;
}

export type ServicesFactory = (env: ScenarioEnv) => EvalServices | Promise<EvalServices>;

export const serviceOf = (svc: EvalServices, name: ServiceName): unknown => svc[name];

export function need<K extends ServiceName>(svc: EvalServices, name: K): NonNullable<EvalServices[K]> {
  const s = svc[name];
  if (!s) throw new Error(`service "${name}" is not available`);
  return s as NonNullable<EvalServices[K]>;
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
}
