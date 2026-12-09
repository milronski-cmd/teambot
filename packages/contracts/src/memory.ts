import { z } from "zod";
import { Confidence, Id, Provenance, Timestamp } from "./common.ts";

export const MemoryKind = z.enum([
  "profile",
  "core",
  "entity",
  "fact",
  "episode",
  "lesson",
  "knowledge",
]);
export type MemoryKind = z.infer<typeof MemoryKind>;

export const MemoryScope = z.object({
  level: z.enum(["private", "team", "global"]),
  agentId: Id.optional(),
  teamId: Id.optional(),
  /** Customer / project / website dossier. */
  projectId: z.string().optional(),
});
export type MemoryScope = z.infer<typeof MemoryScope>;

export const MemoryItem = z.object({
  id: Id,
  kind: MemoryKind,
  scope: MemoryScope,
  title: z.string().optional(),
  content: z.string(),
  source: Provenance,
  confidence: Confidence.default(0.7),
  validFrom: Timestamp.optional(),
  /** Superseded facts get validUntil + supersededBy; they are not deleted. */
  validUntil: Timestamp.optional(),
  supersededBy: Id.optional(),
  entityIds: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  pinned: z.boolean().default(false),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type MemoryItem = z.infer<typeof MemoryItem>;

export const Entity = z.object({
  id: z.string(),
  type: z.enum(["person", "company", "website", "domain", "product", "keyword", "place", "other"]),
  name: z.string(),
  attributes: z.record(z.string(), z.string()).default({}),
  relations: z.array(z.object({ type: z.string(), targetId: z.string() })).default([]),
});
export type Entity = z.infer<typeof Entity>;

/** What MemoryService.write/supersede accept: the input shape (defaults optional). */
export type MemoryDraft = Omit<z.input<typeof MemoryItem>, "id" | "createdAt" | "updatedAt"> & { id?: string };

/**
 * An empty query returns the most recent items first. agentId means "search as this agent": private items of
 * other agents and scopes the agent may not see are left out.
 */
export const MemorySearch = z.object({
  query: z.string(),
  agentId: Id.optional(),
  kinds: z.array(MemoryKind).optional(),
  scope: MemoryScope.partial().optional(),
  includeExpired: z.boolean().default(false),
  limit: z.number().int().positive().max(100).default(12),
  /** Token budget for auto-recall. */
  maxTokens: z.number().int().positive().optional(),
});
export type MemorySearch = z.infer<typeof MemorySearch>;

export const MemoryHit = z.object({
  item: MemoryItem,
  score: z.number(),
  why: z.enum(["keyword", "semantic", "entity", "recent", "pinned"]),
});
export type MemoryHit = z.infer<typeof MemoryHit>;

/** Every write goes through the journal so it can be undone. */
export const MemoryJournalEntry = z.object({
  id: Id,
  op: z.enum(["create", "update", "supersede", "delete", "forget", "promote", "merge"]),
  itemId: Id,
  before: MemoryItem.optional(),
  after: MemoryItem.optional(),
  actor: z.string(),
  at: Timestamp,
  /** Groups the changes of one maintenance run (dream) so they can be undone together. */
  batchId: z.string().optional(),
  undone: z.boolean().default(false),
});
export type MemoryJournalEntry = z.infer<typeof MemoryJournalEntry>;

/**
 * Model output of the capture step of captureFromTurn (responseSchema of prompts/memory capture). Fixed here so
 * scripted eval models work with any memory implementation. An empty items list is the normal answer for most turns.
 * A second call classifies each candidate against similar stored items (CaptureVerdicts); "updates" and
 * "contradicts" supersede the old item.
 */
export const CapturedFact = z.object({
  kind: z.enum(["fact", "profile", "lesson", "episode", "entity"]),
  content: z.string(),
  title: z.string().optional(),
  confidence: Confidence,
  scope: z.enum(["private", "team", "global"]).default("private"),
  /** Stated by the user (not inferred by the agent). */
  fromUser: z.boolean().default(false),
  /** The user corrected the agent: stored as a lesson. */
  correction: z.boolean().default(false),
  entities: z.array(z.object({ name: z.string(), type: Entity.shape.type })).default([]),
  validUntil: Timestamp.optional(),
});
export type CapturedFact = z.infer<typeof CapturedFact>;
export const CapturedFacts = z.object({ items: z.array(CapturedFact) });
export type CapturedFacts = z.infer<typeof CapturedFacts>;
export const CaptureVerdicts = z.object({
  verdicts: z.array(z.object({ index: z.number().int(), relation: z.enum(["duplicate", "updates", "contradicts", "unrelated"]) })),
});
export type CaptureVerdicts = z.infer<typeof CaptureVerdicts>;

export interface DreamResult {
  merged: number;
  promoted: number;
  expired: number;
  lessons: number;
  /** undoBatch(batchId) reverts the whole night. */
  batchId: string;
}
