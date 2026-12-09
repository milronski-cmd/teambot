import { ToolDescriptor, type JobHandler, type Routine } from "@teambot/contracts";
import { createDevFakes, type DevFakes } from "../src/dev-fakes.ts";
import type { PackageFactories, PlatformTool } from "../src/wiring/types.ts";

export interface FakeWiring {
  factories: PackageFactories;
  fakes: DevFakes;
  /** Factory and lifecycle calls in order ("create:createVault", "start:runtime.recover", ...). */
  calls: string[];
  /** The deps object each factory got. */
  deps: Map<string, Record<string, unknown>>;
  handlers: Map<string, JobHandler>;
  registered: string[];
  routines: Map<string, Routine>;
}

const tool = (id: string): PlatformTool => ({
  descriptor: ToolDescriptor.parse({ id, name: id, description: id, inputSchema: { type: "object" } }),
  handler: async () => ({ ok: true }),
});

/** All 30 package factories backed by the dev fakes, recording what the composition root does with them. */
export function fakeFactories(opts: { failTool?: string; failStart?: string } = {}): FakeWiring {
  const fakes = createDevFakes({ simulate: false });
  const s = fakes.services;
  const calls: string[] = [];
  const deps = new Map<string, Record<string, unknown>>();
  const handlers = new Map<string, JobHandler>();
  const registered: string[] = [];
  const routines = new Map<string, Routine>();
  const life = (name: string, ret?: unknown) => () => {
    calls.push(`life:${name}`);
    if (opts.failStart === name) throw new Error(`${name} broke`);
    return ret;
  };
  const make = <T>(name: string, build: () => T) => (d?: unknown) => {
    calls.push(`create:${name}`);
    deps.set(name, (d ?? {}) as Record<string, unknown>);
    return build();
  };

  // Typed loosely on purpose: the fakes implement what the composition root calls, not every package extra.
  const factories = {
    createAuditLog: make("createAuditLog", () => s.audit),
    createVault: make("createVault", () => s.vault),
    createBudgetService: make("createBudgetService", () => s.budget),
    createApprovalService: make("createApprovalService", () => s.approvals),
    createToolGate: make("createToolGate", () => ({
      ...s.toolGate,
      register(d: ToolDescriptor) {
        if (d.id === opts.failTool) throw new Error("duplicate tool");
        registered.push(d.id);
      },
    })),
    createSecuritySweep: make("createSecuritySweep", () => ({ handler: async () => ({ nothing: true, important: false, needsYou: false }) })),
    createDrivers: make("createDrivers", () => []),
    createModelGateway: make("createModelGateway", () => ({ ...s.models, localEmbedding: { ...s.embeddings!, apply: life("embeddings.apply") } })),
    createScheduler: make("createScheduler", () => ({
      ...s.scheduler,
      registerHandler(kind: string, h: JobHandler) {
        calls.push(`handler:${kind}`);
        handlers.set(kind, h);
      },
      routines: () => [...routines.values()],
      upsertRoutine(r: Routine) {
        routines.set(r.id, r);
        return r;
      },
      start: life("scheduler.start"),
      stop: async () => void life("scheduler.stop")(),
    })),
    createWindowsWakeTimer: make("createWindowsWakeTimer", () => ({ set: async () => {}, clear: async () => {} })),
    createAgentRegistry: make("createAgentRegistry", () => ({
      ...s.registry,
      sync: life("registry.sync"),
      ensureChiefOfStaff: life("registry.ensureChiefOfStaff", s.registry.chiefOfStaff()),
      watch: () => (life("registry.watch")(), life("registry.unwatch")),
      useStatusSources: life("registry.useStatusSources"),
    })),
    createThreadStore: make("createThreadStore", () => s.threads),
    createGoalService: make("createGoalService", () => s.orchestrator.goals),
    createOrchestrator: make("createOrchestrator", () => ({
      ...s.orchestrator,
      start: life("orchestrator.start"),
      stop: life("orchestrator.stop"),
      tools: () => [tool("delegate_task")],
    })),
    createMemoryService: make("createMemoryService", () => ({ ...s.memory, flush: async () => void life("memory.flush")() })),
    createMemoryTools: make("createMemoryTools", () => [tool("memory_search")]),
    createDecisionCouncil: make("createDecisionCouncil", () => ({ ...s.council, get: () => undefined, markExecuted: () => undefined })),
    createChangeLedger: make("createChangeLedger", () => s.ledger),
    createCouncilTools: make("createCouncilTools", () => [tool("propose_change")]),
    createSkillService: make("createSkillService", () => ({ ...s.skills, refresh: life("skills.refresh") })),
    createSkillTools: make("createSkillTools", () => [tool("skill_load")]),
    createKnowledgeService: make("createKnowledgeService", () => ({ ...s.knowledge, syncRoutines: life("knowledge.syncRoutines") })),
    createKnowledgeTools: make("createKnowledgeTools", () => [tool("knowledge_search")]),
    createComputerService: make("createComputerService", () => ({
      ...s.computer,
      tools: () => [tool("computer_use")],
      checkLogins: async () => [
        { loginId: "lgn_a", status: "expired" as const, changed: true },
        { loginId: "lgn_b", status: "ok" as const, changed: true },
        { loginId: "lgn_c", status: "expired" as const, changed: false },
      ],
      close: async () => void life("computer.close")(),
    })),
    createMcpHub: make("createMcpHub", () => ({
      ...s.mcp,
      connectAll: async () => void life("mcp.connectAll")(),
      serveTeamBotTools: async () => (life("mcp.serveTeamBotTools")(), { stdioCommand: [], httpUrl: "" }),
      close: async () => void life("mcp.close")(),
    })),
    createAgentRuntime: make("createAgentRuntime", () => ({
      ...s.runtime,
      recover: life("runtime.recover", []),
      stop: async (id: string) => {
        calls.push(`life:runtime.stop:${id}`);
        await s.runtime.stop(id);
      },
      close: async () => void life("runtime.close")(),
    })),
    createChannelGateway: make("createChannelGateway", () => ({
      ...s.gateway,
      configure: async (c: unknown) => (life("gateway.configure")(), s.gateway.configure(c as never)),
      start: async () => void life("gateway.start")(),
      stop: async () => void life("gateway.stop")(),
      pushTargets: () => [],
      sendToOwners: async () => 0,
      closeActions: async () => {},
    })),
    createNotifier: make("createNotifier", () => ({ ...s.notifier, close: life("notifier.close") })),
    createGatewayTools: make("createGatewayTools", () => [tool("notify_user")]),
    createSummaryJob: make("createSummaryJob", () => async () => ({ nothing: true, important: false, needsYou: false })),
  } as unknown as PackageFactories;
  return { factories, fakes, calls, deps, handlers, registered, routines };
}
