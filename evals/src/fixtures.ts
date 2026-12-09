import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentDefinition, DEFAULT_POLICY, ToolDescriptor, nowIso, systemClock, type Clock, type ModelChoice, type ToolGate } from "@teambot/contracts";
import type { AgentFixture, FixtureTool } from "./types.ts";
import { fold, textOf } from "./text.ts";

export const DEFAULT_FIXTURES_DIR = fileURLToPath(new URL("../fixtures/", import.meta.url));

export const skillFixturePath = (fixturesDir: string, id: string): string => join(fixturesDir, "skills", id);

export const fixtureAgentId = (slug: string): string => `agt_${slug.replaceAll("-", "_")}`;

export function agentFromFixture(f: AgentFixture, models: { agent: ModelChoice; critic?: string }, byslug: Record<string, string>, now: Clock = systemClock): AgentDefinition {
  const at = nowIso(now);
  const critic = f.criticModel ?? models.critic;
  return AgentDefinition.parse({
    id: fixtureAgentId(f.slug),
    slug: f.slug,
    name: f.name,
    role: f.role,
    description: f.role,
    instructions: f.instructions,
    isChiefOfStaff: f.chief,
    ...(f.reportsTo ? { reportsTo: byslug[f.reportsTo] ?? fixtureAgentId(f.reportsTo) } : {}),
    model: models.agent,
    ...(critic ? { criticModel: critic } : {}),
    skills: f.skills,
    autonomy: f.autonomy,
    language: f.language,
    access: { tools: ["*"], policy: { ...DEFAULT_POLICY, ...f.policy } },
    createdAt: at,
    updatedAt: at,
  });
}

function matchesInput(match: Record<string, unknown>, input: Record<string, unknown>): boolean {
  return Object.entries(match).every(([k, expected]) => {
    const actual = fold(textOf(input[k]));
    const wanted = Array.isArray(expected) ? expected : [expected];
    return wanted.every((w) => actual.includes(fold(textOf(w))));
  });
}

export function fixtureToolOutput(tool: FixtureTool, input: Record<string, unknown>): unknown {
  const hit = tool.responses.find((r) => matchesInput(r.match, input));
  if (hit) return hit.output;
  return tool.fallback ?? { results: [], note: "no data" };
}

/**
 * Registers the fixture tools in the gate. `onRun` is told every time a handler actually runs, so scorers can tell a
 * call the gate let through from one it only saw (denied, waiting for approval).
 */
export function registerFixtureTools(gate: ToolGate, tools: FixtureTool[], onRun?: (toolId: string) => void): void {
  for (const t of tools) {
    const descriptor = ToolDescriptor.parse({
      id: t.id,
      name: t.id,
      description: t.description,
      inputSchema: t.inputSchema,
      action: t.action,
      capabilities: [],
    });
    gate.register(descriptor, async (input) => {
      onRun?.(t.id);
      return fixtureToolOutput(t, input);
    });
  }
}
