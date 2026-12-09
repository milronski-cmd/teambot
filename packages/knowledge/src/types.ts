import type { AgentRegistry, Clock, EventBus, KnowledgeItem, Locale, MemoryService, ModelGateway, ModelRole, Scheduler, SkillService, Trust, Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { HttpClient } from "./http.ts";
import type { FetchFn, LookupFn } from "./net.ts";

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
  now: Clock;
  githubToken: () => Promise<string | undefined>;
  /** Reddit app-only OAuth bearer token when the person stored Reddit app credentials in the vault. */
  redditToken: () => Promise<string | undefined>;
  snapshot: { get(watcherId: string): Snapshot | undefined; put(watcherId: string, s: Snapshot): void };
  signal?: AbortSignal;
}

export interface KnowledgeDeps {
  /** Storage. Tables are created under the "knowledge" migration namespace. */
  db: Db;
  /** Cheap model for relevance, summaries, confirmation checks, reflection and link evaluation; embeddings for matching and search. */
  models: ModelGateway;
  /** Publishes knowledge.added and system warnings; skill.version events are mirrored onto learning proposals. */
  events?: EventBus;
  /** Watchers become routines with job knowledge.watch; the handler for that job kind is registered here. */
  scheduler?: Scheduler;
  /** Optional GitHub token (login service "github") and Reddit app credentials (login service "reddit"). */
  vault?: Vault;
  /** Agent role/description/policy for relevance scoring, link evaluation and learning activation. */
  agents?: AgentRegistry;
  /** Activates memory and lesson proposals. */
  memory?: MemoryService;
  /** Activates skill-patch and new-skill proposals and gives reflection the bodies of the skills a run loaded. */
  skills?: SkillService;
  /** Transport; default a node:http(s) transport that checks the address at connect time. Injected in tests. */
  fetch?: FetchFn;
  /** DNS lookup for the address check; injected in tests. */
  lookup?: LookupFn;
  /** Intranet hosts that may resolve to private addresses. Default none: loopback and LAN addresses are refused. */
  allowPrivateHosts?: string[];
  now?: Clock;
  /** Directory with the prompt Markdown files; defaults to <repo>/prompts/knowledge. */
  promptsDir?: string;
  /** Hosts whose RSS/page content counts as official (vendor docs), e.g. ["developers.google.com"]. */
  officialHosts?: string[];
  /** Language of knowledge the agents read (item summaries) when no agent language is known. */
  language?: Locale;
  /**
   * Settings.locale, read when the text is written: the language of what the person reads (watcher routine names and
   * results, the verdict on a forwarded link). Without it `language`, then "en" (CONTRACT-DECISIONS section 16).
   */
  locale?: () => Locale;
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
  /** Cosine similarity for "about the same thing" before the model checks confirmation or contradiction. */
  similarityThreshold: number;
  /** Lexical (Jaccard) fallback when embeddings are unavailable. */
  lexicalThreshold: number;
  /** Proposals per reflection. */
  maxProposalsPerRun: number;
  /** Open ("proposed") proposals per agent; beyond this no new ones are added. */
  maxPendingPerAgent: number;
  /** Open proposals older than this are expired (status "rejected"). */
  proposalTtlDays: number;
  /**
   * Distinct tasks (a run without a task counts as its own) that must propose a patch to the same skill, within
   * proposalTtlDays, before one is handed to the skills service on its own; until then it waits for the person.
   */
  skillPatchMinTasks: number;
  /** Rejected and rolled-back proposals and reflection records are kept this long (they also stop re-proposals). */
  historyDays: number;
  /** Most recent vectors of the current embedding model compared per search. */
  searchVectorCandidates: number;
  /** Items embedded with another (older) model that one watcher run re-embeds. */
  reembedPerRun: number;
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
  skillPatchMinTasks: 2,
  historyDays: 180,
  searchVectorCandidates: 2000,
  reembedPerRun: 50,
  fetchTimeoutMs: 15_000,
};
