import { z } from "zod";
import { Id, Timestamp, Trust } from "./common.ts";

export const WatcherKind = z.enum(["rss", "reddit", "github", "hackernews", "youtube", "forum", "newsletter", "web-page", "google-updates"]);

export const Watcher = z.object({
  id: Id,
  kind: WatcherKind,
  /** Feed URL, subreddit, search terms, repo, channel… */
  target: z.string(),
  query: z.string().optional(),
  agentIds: z.array(Id).default([]),
  /** Starting trust for items from this watcher; default by kind (GitHub/Reddit/forums community, vendor feeds official). */
  trust: Trust.optional(),
  cron: z.string().default("0 */6 * * *"),
  enabled: z.boolean().default(true),
  lastRunAt: Timestamp.optional(),
});
export type Watcher = z.infer<typeof Watcher>;

/**
 * Community knowledge is not ignored: it starts at "community" and rises when several
 * sources or our own results confirm it.
 */
export const KnowledgeItem = z.object({
  id: Id,
  url: z.string(),
  title: z.string(),
  summary: z.string(),
  sourceKind: WatcherKind.or(z.enum(["manual", "user-forwarded"])),
  trust: Trust,
  /** Trust of the item's own source before confirmations raised `trust`. */
  sourceTrust: Trust.optional(),
  confirmations: z.array(z.object({ url: z.string(), at: Timestamp })).default([]),
  relevance: z.record(Id, z.number()).default({}),
  publishedAt: Timestamp.optional(),
  fetchedAt: Timestamp,
  contentHash: z.string(),
});
export type KnowledgeItem = z.infer<typeof KnowledgeItem>;

/**
 * After each task: reflection -> proposals (memory, skill patch, new skill) -> test -> active.
 * The knowledge service activates them through the owning service: memory and lesson -> MemoryService.write
 * (status active; rollback forgets it), skill-patch -> SkillService.proposeVersion (status shadow; the skills
 * service tests, promotes or rolls back and knowledge mirrors the skill.version events), new-skill -> waits for the
 * person (POST /learning/:id/approve), then SkillService.create.
 */
export const LearningProposal = z.object({
  id: Id,
  /** Absent for proposals from a forwarded link. */
  runId: Id.optional(),
  agentId: Id,
  source: z.enum(["run", "forwarded"]).default("run"),
  kind: z.enum(["memory", "lesson", "skill-patch", "new-skill"]),
  /** Skill id for skill-patch; memory scope ("private:<agentId>", "team:<teamId>", "global") for memory and lesson. */
  target: z.string().optional(),
  title: z.string(),
  diff: z.string(),
  rationale: z.string(),
  testResult: z.enum(["not-run", "passed", "failed"]).default("not-run"),
  status: z.enum(["proposed", "shadow", "active", "rejected", "rolled-back"]).default("proposed"),
  createdAt: Timestamp,
});
export type LearningProposal = z.infer<typeof LearningProposal>;

/** POST /learning/:id/:action. approve = activate a held proposal, reject, rollback = undo an active one. */
export const LearningAction = z.enum(["approve", "reject", "rollback"]);
export type LearningAction = z.infer<typeof LearningAction>;
