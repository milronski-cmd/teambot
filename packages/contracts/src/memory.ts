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
  undone: z.boolean().default(false),
});
export type MemoryJournalEntry = z.infer<typeof MemoryJournalEntry>;
