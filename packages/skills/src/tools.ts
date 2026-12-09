import { describeWith, PLATFORM_TOOLS, ServiceError, SkillFeedback, type Locale, type SkillMeta, type ToolDescriptor, type ToolEntry } from "@teambot/contracts";
import { DEFAULT_PROMPTS_DIR, Messages, Prompts, sections } from "./text.ts";
import type { TeamBotSkillService } from "./types.ts";

const VERDICTS = SkillFeedback.shape.verdict.options;
type SkillToolId = "skill_load" | "skill_read" | "skill_feedback";

function descriptor(id: SkillToolId, description: string, inputSchema: Record<string, unknown>): ToolDescriptor {
  return { id, name: id, description, inputSchema, capabilities: [], action: PLATFORM_TOOLS[id].action, source: "core", requiresChangeProposal: false, deferred: false };
}

/**
 * Agent tools for the ToolGate (platform tools owned by skills, all base): skill_load (the trace-recorded load),
 * skill_read (files of a loaded skill) and skill_feedback. Loading through the tool is what makes skill use
 * visible in the run trace.
 */
export function createSkillTools(skills: TeamBotSkillService, opts: { promptsDir?: string; locale?: Locale } = {}): ToolEntry[] {
  const docs = sections(new Prompts(opts.promptsDir ?? DEFAULT_PROMPTS_DIR).get("tools"));
  const doc = (k: string) => docs.get(k) ?? k;
  const msg = new Messages(opts.locale ?? "nl");
  const fail = (code: string, status: number, vars: Record<string, string> = {}): never => {
    throw new ServiceError(code, status, msg.t(`error.${code}`, vars));
  };
  const text = (v: unknown, field: string): string => (typeof v === "string" && v.trim() ? v.trim() : fail("field-required", 400, { field }));
  /** Merged skills point at their successor, which is the id their loads are recorded under. */
  const resolve = (id: string): SkillMeta => {
    let meta = skills.get(id);
    for (let hops = 0; meta?.supersededBy && meta.status === "archived" && hops < 5; hops++) meta = skills.get(meta.supersededBy);
    return meta ?? fail("skill-not-found", 404, { skill: id });
  };
  return [
    {
      descriptor: descriptor("skill_load", doc("skill_load"), {
        type: "object",
        properties: { skillId: { type: "string" } },
        required: ["skillId"],
      }),
      handler: async (input, ctx) => skills.load(text(input.skillId, "skillId"), ctx.runId, ctx.agent.id),
      describeCall: describeWith({ nl: "de skill {skillId} laden", en: "load the skill {skillId}" }),
    },
    {
      descriptor: descriptor("skill_read", doc("skill_read"), {
        type: "object",
        properties: { skillId: { type: "string" }, path: { type: "string" } },
        required: ["skillId", "path"],
      }),
      handler: async (input, ctx) => ({ content: await skills.readReference(text(input.skillId, "skillId"), text(input.path, "path"), ctx.runId) }),
      describeCall: describeWith({ nl: "{path} uit de skill {skillId} lezen", en: "read {path} from the skill {skillId}" }),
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
        const verdict = VERDICTS.find((v) => v === input.verdict) ?? fail("invalid-verdict", 400, { verdicts: VERDICTS.join(", ") });
        const reason = text(input.reason, "reason");
        if (reason.length < 3) fail("field-required", 400, { field: "reason" });
        const meta = resolve(skillId);
        const loaded = skills.loadsForRun(ctx.runId).find((l) => l.skillId === meta.id) ?? fail("not-loaded-in-run", 409, { skill: skillId });
        const f = skills.feedback({ skillId: meta.id, version: loaded.version, runId: ctx.runId, agentId: ctx.agent.id, verdict, reason });
        return { recorded: f.id };
      },
      describeCall: describeWith({ nl: "feedback geven op de skill {skillId}: “{reason}”", en: "give feedback on the skill {skillId}: “{reason}”" }),
    },
  ];
}
