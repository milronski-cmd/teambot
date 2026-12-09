/**
 * Binds the factory table to the real platform packages. Loaded at runtime by loadPackageFactories() and kept out
 * of the main typecheck (tsconfig.json excludes it); `pnpm --filter @teambot/server typecheck:wiring` checks it.
 */
import * as automation from "@teambot/automation";
import * as computer from "@teambot/computer";
import * as council from "@teambot/council";
import * as drivers from "@teambot/drivers";
import * as engine from "@teambot/engine";
import * as gateway from "@teambot/gateway";
import * as knowledge from "@teambot/knowledge";
import * as mcp from "@teambot/mcp";
import * as memory from "@teambot/memory";
import * as orchestrator from "@teambot/orchestrator";
import * as providers from "@teambot/providers";
import * as security from "@teambot/security";
import * as skills from "@teambot/skills";
import type { PackageFactories } from "./types.ts";

export const factories = {
  createAuditLog: security.createAuditLog,
  createVault: security.createVault,
  createBudgetService: security.createBudgetService,
  createApprovalService: security.createApprovalService,
  createToolGate: security.createToolGate,
  createSecuritySweep: security.createSecuritySweep,
  createDrivers: drivers.createDrivers,
  createModelGateway: providers.createModelGateway,
  createScheduler: automation.createScheduler,
  createWindowsWakeTimer: automation.createWindowsWakeTimer,
  createAgentRegistry: orchestrator.createAgentRegistry,
  createThreadStore: orchestrator.createThreadStore,
  createGoalService: orchestrator.createGoalService,
  createOrchestrator: orchestrator.createOrchestrator,
  createMemoryService: memory.createMemoryService,
  createMemoryTools: memory.createMemoryTools,
  createDecisionCouncil: council.createDecisionCouncil,
  createChangeLedger: council.createChangeLedger,
  createCouncilTools: council.createCouncilTools,
  createSkillService: skills.createSkillService,
  createSkillTools: skills.createSkillTools,
  createKnowledgeService: knowledge.createKnowledgeService,
  createKnowledgeTools: knowledge.createKnowledgeTools,
  createComputerService: computer.createComputerService,
  createMcpHub: mcp.createMcpHub,
  createAgentRuntime: engine.createAgentRuntime,
  createChannelGateway: gateway.createChannelGateway,
  createNotifier: gateway.createNotifier,
  createGatewayTools: gateway.createGatewayTools,
  createSummaryJob: gateway.createSummaryJob,
} satisfies PackageFactories;
