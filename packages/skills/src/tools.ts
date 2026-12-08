import type { ToolDescriptor, ToolHandler } from "@teambot/contracts";
import { DEFAULT_PROMPTS_DIR, Prompts, sections } from "./text.ts";
import type { TeamBotSkillService } from "./types.ts";

const VERDICTS = ["worked", "did-not-work", "outdated", "bad"] as const;

function descriptor(id: string, description: string, inputSchema: Record<string, unknown>): ToolDescriptor {
  return { id, name: id, description, inputSchema, capabilities: [], action: "read", source: "core", requiresChangeProposal: false, deferred: false };
}

const text = (v: unknown, field: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${field} is required`);
  return v.trim();
};

/**
 * Agent tools for the ToolGate: skill_load (the trace-recorded load), skill_read (references) and
 * skill_feedback. Loading through the tool is what makes skill use visible in the run trace.
 */
export function createSkillTools(skills: TeamBotSkillService, promptsDir = DEFAULT_PROMPTS_DIR): { descriptor: ToolDescriptor; handler: ToolHandler }[] {
  const docs = sections(new Prompts(promptsDir).get("tools"));
  const doc = (k: string) => docs.get(k) ?? k;
  return [
    {
      descriptor: descriptor("skill_load", doc("skill_load"), {
        type: "object",
        properties: { skillId: { type: "string" } },
        required: ["skillId"],
      }),
      handler: async (input, ctx) => skills.load(text(input.skillId, "skillId"), ctx.runId),
    },
    {
      descriptor: descriptor("skill_read", doc("skill_read"), {
        type: "object",
        properties: { skillId: { type: "string" }, path: { type: "string" } },
        required: ["skillId", "path"],
      }),
      handler: async (input) => ({ content: await skills.readReference(text(input.skillId, "skillId"), text(input.path, "path")) }),
    },
    {
      descriptor: descriptor("skill_feedback", doc("skill_feedback"), {
        type: "object",
        properties: {
          skillId: { type: "string" },
          verdict: { type: "string", enum: [...VERDICTS] },
          reason: { type: "string", minLength: 3 },
        },
        required: ["skillId", "verdict", "reason"],
      }),
      handler: async (input, ctx) => {
        const skillId = text(input.skillId, "skillId");
        const verdict = VERDICTS.find((v) => v === input.verdict);
        if (!verdict) throw new Error(`verdict must be one of ${VERDICTS.join(", ")}`);
        // versions() resolves merged skills to their successor, which is the id the load was recorded under.
        const resolved = skills.versions(skillId)[0]?.skillId ?? skillId;
        const loaded = skills.loadsForRun(ctx.runId).find((l) => l.skillId === resolved);
        if (!loaded) throw new Error(`Skill ${skillId} was not loaded in this run; feedback is only for skills you used`);
        const f = skills.feedback({ skillId: resolved, version: loaded.version, runId: ctx.runId, agentId: ctx.agent.id, verdict, reason: text(input.reason, "reason") });
        return { recorded: f.id };
      },
    },
  ];
}
