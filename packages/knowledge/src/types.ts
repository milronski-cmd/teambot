import type { AgentRegistry, EventBus, KnowledgeItem, ModelGateway, ModelRole, Scheduler, Trust, Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { FetchFn, HttpClient } from "./http.ts";

/** One thing a source returned, before relevance and summary. */
export interface RawEntry {
  /** Stable id within the source (guid, post id, release id…). */
  key: string;
  url: string;
  title: string;
  /** Plain text. */
  content: string;
  publishedAt?: string;
  sourceKind: KnowledgeItem["sourceKind"];
  /** Set when the adapter knows better than the default rule, e.g. a project's own release notes are official. */
  trust?: Trust;
  /** Web-page changes share one URL; they are deduplicated on content only. */
  sameUrlMayChange?: boolean;
}

export interface Snapshot {
  hash: string;
  text: string;
  at: string;
}

export interface SourceContext {
  http: HttpClient;
  now: () => Date;
  githubToken: () => Promise<string | undefined>;
  snapshot: { get(watcherId: string): Snapshot | undefined; put(watcherId: string, s: Snapshot): void };
  signal?: AbortSignal;
}

export interface KnowledgeDeps {
  /** Storage. Tables are created under the "knowledge" migration namespace. */
  db: Db;
  /** Cheap model for relevance, summaries, confirmation checks, reflection and link evaluation; embeddings for matching and search. */
  models: ModelGateway;
  /** Watcher failures are published as "system" warn events. */
  events?: EventBus;
  /** Watchers become routines; a "knowledge.watch" job handler is registered. */
  scheduler?: Scheduler;
  /** Optional GitHub token: first login with service "github" whose secret has token/apiKey/access_token. */
  vault?: Vault;
  /** Agent role/description for relevance scoring and link evaluation. */
  agents?: AgentRegistry;
  /** Injected for tests; defaults to global fetch. */
  fetch?: FetchFn;
  now?: () => Date;
  /** Directory with the prompt Markdown files; defaults to <repo>/prompts/knowledge. */
  promptsDir?: string;
  /** Hosts whose RSS/page content counts as official (vendor docs), e.g. ["developers.google.com"]. */
  officialHosts?: string[];
  /** Language for summaries when no agent language is known. */
  language?: "nl" | "en";
  /** Agent id used as routine owner for watchers without agents. Default "system". */
  systemAgentId?: string;
  /** Time zone for watcher cron routines. Default: the PC's time zone. */
  timeZone?: string;
  /** Model role per step. Default "cheap" everywhere, "embedding" via models.embed. */
  roles?: Partial<Record<"relevance" | "summary" | "confirm" | "reflect" | "evaluate", ModelRole>>;
  limits?: Partial<KnowledgeLimits>;
}

export interface KnowledgeLimits {
  /** New entries considered per watcher run (newest first). */
  maxEntriesPerRun: number;
  /** Entries per relevance call. */
  relevanceBatch: number;
  /** Minimum relevance (0..1) for at least one agent to keep an entry. */
  relevanceThreshold: number;
  /** Cosine similarity for "about the same thing" before the model checks confirmation. */
  similarityThreshold: number;
  /** Lexical (Jaccard) fallback when embeddings are unavailable. */
  lexicalThreshold: number;
  /** Proposals per reflection. */
  maxProposalsPerRun: number;
  /** Open ("proposed") proposals per agent; beyond this no new ones are added. */
  maxPendingPerAgent: number;
  /** Open proposals older than this are expired (status "rejected"). */
  proposalTtlDays: number;
  fetchTimeoutMs: number;
}

export const DEFAULT_LIMITS: KnowledgeLimits = {
  maxEntriesPerRun: 30,
  relevanceBatch: 15,
  relevanceThreshold: 0.6,
  similarityThreshold: 0.82,
  lexicalThreshold: 0.45,
  maxProposalsPerRun: 3,
  maxPendingPerAgent: 25,
  proposalTtlDays: 30,
  fetchTimeoutMs: 15_000,
};
