import { Db, EventLog } from "@teambot/store";
import { createEventIndex } from "./event-index.ts";
import { createSettingsStore } from "./settings-store.ts";
import type { AvailableServices, ServiceName } from "./services.ts";
import { createTemplateCatalog } from "./templates.ts";

/**
 * The real factories the composition root calls, in dependency order. The integration phase replaces
 * `pending` entries with calls; until then wireServices() wires only what this package owns, and every
 * route that needs a pending service answers 503 (service-unavailable).
 *
 * Each factory takes ONE deps object typed with contract interfaces (see the package READMEs).
 */
export const REAL_FACTORIES: readonly { provides: ServiceName[]; factory: string; from: string; needs: string }[] = [
  { provides: ["models"], factory: "createModelGateway", from: "@teambot/providers", needs: "db, bus, vault (provider-<id> logins hold API keys), settings.routing" },
  { provides: ["audit"], factory: "createAuditLog", from: "@teambot/security", needs: "db" },
  { provides: ["vault"], factory: "createVault", from: "@teambot/security", needs: "db, home (paths.vault)" },
  { provides: ["budget"], factory: "createBudgetService", from: "@teambot/security", needs: "db, bus, registry" },
  { provides: ["approvals"], factory: "createApprovalService", from: "@teambot/security", needs: "db, bus, scheduler (durable waits), notifier" },
  { provides: ["toolGate"], factory: "createToolGate", from: "@teambot/security", needs: "bus, approvals, vault, audit, budget, ledger" },
  { provides: ["scheduler"], factory: "createScheduler", from: "@teambot/automation", needs: "db, bus" },
  { provides: ["memory"], factory: "createMemoryService", from: "@teambot/memory", needs: "db, bus, models" },
  { provides: ["skills"], factory: "createSkillService", from: "@teambot/skills", needs: "db, bus, models, home (paths.skills)" },
  { provides: ["knowledge"], factory: "createKnowledgeService", from: "@teambot/knowledge", needs: "db, bus, models, memory, skills, scheduler" },
  { provides: ["registry"], factory: "createAgentRegistry", from: "@teambot/orchestrator", needs: "db, bus, home (paths.agents)" },
  { provides: ["threads"], factory: "createThreadStore", from: "@teambot/orchestrator", needs: "db, bus" },
  { provides: ["council", "ledger"], factory: "createDecisionCouncil / createChangeLedger", from: "@teambot/council", needs: "db, bus, models, approvals" },
  { provides: ["runtime"], factory: "createAgentRuntime", from: "@teambot/engine", needs: "bus, models, toolGate, skills, memory, budget, drivers (createDrivers from @teambot/drivers)" },
  { provides: ["orchestrator"], factory: "createOrchestrator", from: "@teambot/orchestrator", needs: "db, bus, runtime, registry, threads, council, skills, memory, scheduler" },
  { provides: ["computer"], factory: "createComputerService", from: "@teambot/computer", needs: "bus, vault, home (paths.computers)" },
  { provides: ["mcp"], factory: "createMcpHub", from: "@teambot/mcp", needs: "db, bus, toolGate" },
  { provides: ["gateway", "notifier"], factory: "createChannelGateway / createNotifier", from: "@teambot/gateway", needs: "db, bus, orchestrator, approvals, vault" },
  { provides: ["drafter"], factory: "createAgentDrafter (this package)", from: "@teambot/server", needs: "models, registry, promptsDir" },
];

export interface WireDeps {
  db: Db;
  templatesDir: string;
}

export interface Wired {
  services: AvailableServices;
  /** Contract services no factory has been called for yet. */
  pending: ServiceName[];
}

/** Server-owned parts, all real and persistent in the given database. */
export function wireServices(deps: WireDeps): Wired {
  const bus = new EventLog(deps.db);
  const services: AvailableServices = {
    bus,
    events: createEventIndex({ db: deps.db }),
    settings: createSettingsStore({ db: deps.db }),
    templates: createTemplateCatalog({ dir: deps.templatesDir }),
  };
  const pending = REAL_FACTORIES.flatMap((f) => f.provides).filter((name) => services[name] === undefined);
  return { services, pending };
}
