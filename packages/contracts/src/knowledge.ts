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
  confirmations: z.array(z.object({ url: z.string(), at: Timestamp })).default([]),
  relevance: z.record(Id, z.number()).default({}),
  publishedAt: Timestamp.optional(),
  fetchedAt: Timestamp,
  contentHash: z.string(),
});
export type KnowledgeItem = z.infer<typeof KnowledgeItem>;

/** After each task: reflection -> proposals (memory, skill patch, new skill) -> test -> activate per trust setting. */
export const LearningProposal = z.object({
  id: Id,
  runId: Id,
  agentId: Id,
  kind: z.enum(["memory", "lesson", "skill-patch", "new-skill"]),
  title: z.string(),
  diff: z.string(),
  rationale: z.string(),
  testResult: z.enum(["not-run", "passed", "failed"]).default("not-run"),
  status: z.enum(["proposed", "shadow", "active", "rejected", "rolled-back"]).default("proposed"),
  createdAt: Timestamp,
});
export type LearningProposal = z.infer<typeof LearningProposal>;
