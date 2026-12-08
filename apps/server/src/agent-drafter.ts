import { z } from "zod";
import { AgentDefinition, AgentAccess, AutonomyLevel, Locale, newId, nowIso, type AgentRegistry, type ModelGateway } from "@teambot/contracts";
import { HttpError } from "./http.ts";
import { loadPrompt } from "./paths.ts";
import type { AgentDrafter } from "./services.ts";

export const DraftFields = z.object({
  name: z.string().min(1).max(80),
  slug: z.string().min(1).max(60),
  role: z.string().min(1).max(200),
  description: z.string().max(2000).default(""),
  instructions: z.string().max(20_000).default(""),
  skills: z.array(z.string()).max(15).default([]),
  tools: z.array(z.string()).max(50).default([]),
  autonomy: AutonomyLevel.default(1),
  language: Locale.optional(),
});
export type DraftFields = z.infer<typeof DraftFields>;

export function slugify(s: string): string {
  const slug = s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return slug || "agent";
}

/**
 * Drafts an agent from a description. Permission limits are applied in code, not left to the model:
 * a draft never gets autonomy 3, never gets "always" for publishing, spending or messaging people, and
 * never gets the "*" (all tools) wildcard.
 */
export function createAgentDrafter(deps: { models: ModelGateway; registry?: AgentRegistry; promptsDir: string; defaultLanguage?: () => "nl" | "en" }): AgentDrafter {
  return {
    async draft(description) {
      const text = description.trim();
      if (text.length < 3) throw new HttpError(400, "description-too-short");
      const res = await deps.models.generate({
        role: "plan",
        system: loadPrompt(deps.promptsDir, "draft-agent"),
        messages: [{ role: "user", parts: [{ type: "text", text }] }],
        responseSchema: z.toJSONSchema(DraftFields, { io: "input" }) as Record<string, unknown>,
        temperature: 0.2,
      });
      const raw = res.json ?? safeJson(res.text);
      const parsed = DraftFields.safeParse(raw);
      if (!parsed.success) throw new HttpError(502, "draft-invalid", parsed.error.issues.slice(0, 5).map((i) => i.path.join(".") + ": " + i.message));
      return toDefinition(parsed.data, deps.registry, deps.defaultLanguage?.() ?? "nl", await deps.models.resolve("act"));
    },
  };
}

function safeJson(text: string): unknown {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try {
    return JSON.parse(m[0]);
  } catch {
    return undefined;
  }
}

export function toDefinition(d: DraftFields, registry: AgentRegistry | undefined, language: "nl" | "en", fallbackModel: string): AgentDefinition {
  const chief = registry?.chiefOfStaff();
  let slug = slugify(d.slug || d.name);
  for (let i = 2; registry?.get(slug); i++) slug = `${slugify(d.slug || d.name).slice(0, 45)}-${i}`;
  // A draft never gets the "all tools" wildcard; the user grants broad access explicitly.
  const access = AgentAccess.parse({ tools: [...new Set(d.tools.filter((t) => t.trim() !== "" && t !== "*"))] });
  const now = nowIso();
  return AgentDefinition.parse({
    id: newId("agt"),
    slug,
    name: d.name,
    role: d.role,
    description: d.description,
    instructions: d.instructions,
    reportsTo: chief?.id,
    isChiefOfStaff: false,
    model: chief?.model ?? { primary: fallbackModel, fallback: [], pauseInsteadOfWeakerFallback: false },
    skills: d.skills,
    access: { ...access, policy: { ...access.policy, publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } },
    autonomy: Math.min(d.autonomy, 2),
    language: d.language ?? language,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });
}
