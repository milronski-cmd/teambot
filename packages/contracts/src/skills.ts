import { z } from "zod";
import { Id, Timestamp, Trust } from "./common.ts";

/**
 * Skills follow the open Agent Skills standard (agentskills.io): a folder with SKILL.md
 * (front matter name + description, Markdown body) and optional references/ and scripts/.
 * TeamBot keeps its own fields under `metadata.teambot` in the front matter.
 */
export const SkillSource = z.object({
  kind: z.enum(["builtin", "github", "skills.sh", "clawhub", "url", "file", "agent-created", "user"]),
  url: z.string().optional(),
  /** Installs are pinned to a commit or content hash. */
  pin: z.string().optional(),
});

export const SkillMeta = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  version: z.string(),
  path: z.string(),
  source: SkillSource,
  trust: Trust,
  /** Task types for which this skill is mandatory (enforced by the engine). */
  requiredForTaskTypes: z.array(z.string()).default([]),
  /** Tools the skill needs; hidden when a tool is missing. */
  requiresTools: z.array(z.string()).default([]),
  /** Pinned skills are never changed automatically. */
  pinned: z.boolean().default(false),
  /** "shadow" = a skill that runs only as a shadow candidate (new agent-created skills); versions shadow separately. */
  status: z.enum(["active", "shadow", "quarantine", "disabled", "archived"]).default("active"),
  /** Successor after a merge; set on the archived skill. */
  supersededBy: z.string().optional(),
  /** Example prompts it must trigger on, and must not trigger on (trigger evals). */
  triggers: z.object({ should: z.array(z.string()).default([]), shouldNot: z.array(z.string()).default([]) }).default({ should: [], shouldNot: [] }),
  updatedAt: Timestamp,
});
export type SkillMeta = z.infer<typeof SkillMeta>;

export const SkillScanReport = z.object({
  skillId: z.string(),
  verdict: z.enum(["clean", "warn", "block"]),
  findings: z.array(z.object({
    rule: z.enum(["exfiltration", "prompt-injection", "destructive-command", "obfuscation", "network", "secrets", "other"]),
    /** critical blocks the install, high quarantines it, medium/low are informational. */
    severity: z.enum(["critical", "high", "medium", "low"]).default("medium"),
    /** Scanner rule id, e.g. "curl_pipe_shell". */
    ruleId: z.string().optional(),
    description: z.string().optional(),
    file: z.string(),
    line: z.number().int().optional(),
    excerpt: z.string(),
  })).default([]),
  scannedAt: Timestamp,
});
export type SkillScanReport = z.infer<typeof SkillScanReport>;

export const SkillFeedback = z.object({
  id: Id,
  skillId: z.string(),
  version: z.string(),
  runId: Id,
  agentId: Id,
  verdict: z.enum(["worked", "did-not-work", "outdated", "bad"]),
  reason: z.string().min(3),
  at: Timestamp,
});
export type SkillFeedback = z.infer<typeof SkillFeedback>;

export const SkillStats = z.object({
  skillId: z.string(),
  version: z.string(),
  loads: z.number().int().default(0),
  runsSucceeded: z.number().int().default(0),
  runsFailed: z.number().int().default(0),
  feedback: z.partialRecord(SkillFeedback.shape.verdict, z.number().int()).default({}),
  lastUsedAt: Timestamp.optional(),
});
export type SkillStats = z.infer<typeof SkillStats>;

/** What the router offers an agent for one task. */
export const SkillOffer = z.object({
  required: z.array(z.string()).default([]),
  fixed: z.array(z.string()).default([]),
  suggested: z.array(z.object({ skillId: z.string(), score: z.number() })).default([]),
});
export type SkillOffer = z.infer<typeof SkillOffer>;

/**
 * POST /skills/:id/:action. enable = status active (also out of quarantine, after the person reviewed it),
 * disable, archive, pin/unpin (pinned skills are never changed automatically), promote = activate the current
 * shadow version now, rollback = restore the previous version.
 */
export const SkillAction = z.enum(["enable", "disable", "archive", "pin", "unpin", "promote", "rollback"]);
export type SkillAction = z.infer<typeof SkillAction>;

/** skill.version event: life of one skill version. */
export const SkillVersionState = z.enum(["proposed", "shadow", "promoted", "rejected", "rolled-back", "restored"]);
export type SkillVersionState = z.infer<typeof SkillVersionState>;

/**
 * New skill written by an agent, the learning loop or the person. Only the person (actor "user…") may set
 * requiredForTaskTypes; for other actors it is ignored, so a skill can never make itself mandatory.
 */
export interface CreateSkillInput {
  name: string;
  description: string;
  body: string;
  requiredForTaskTypes?: string[];
  requiresTools?: string[];
  triggers?: { should?: string[]; shouldNot?: string[] };
}
