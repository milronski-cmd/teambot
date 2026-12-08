import type {
  AgentRegistry, EventBus, Locale, ModelGateway, Notifier, Scheduler, SkillMeta, SkillScanReport, SkillService, ToolGate,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { ScanReport } from "./scanner.ts";
import type { VersionStatus } from "./store.ts";

export interface SkillServiceOptions {
  /** How many skills the router suggests on top of required + fixed. */
  suggestCount: number;
  /** Minimum cosine score for an embedding suggestion; below it nothing is suggested. */
  minEmbeddingScore: number;
  /** Minimum TF-IDF score when no embedding model is reachable. */
  minLexicalScore: number;
  chunkChars: number;
  /** Cap on the text (body + references) that is embedded per skill. */
  maxEmbedChars: number;
  /** Runs each of shadow and active need before a shadow version is judged. */
  shadowMinRuns: number;
  /** A promoted version is rolled back when its success rate drops this far below the old baseline. */
  regressionMargin: number;
  /** Runs after promotion during which regressions roll back automatically. */
  probationRuns: number;
  /** Non-builtin skills without a load for this long are archived by curate() (if not protected). */
  archiveAfterDays: number;
  duplicateThreshold: number;
  maxPendingProposals: number;
  proposalTtlDays: number;
  /** Let curate() apply verified merges itself (one model call per merge). Off by default. */
  autoMerge: boolean;
  maxMergesPerRun: number;
  maxSkillBytes: number;
}

export const DEFAULT_OPTIONS: SkillServiceOptions = {
  suggestCount: 3,
  minEmbeddingScore: 0.3,
  minLexicalScore: 0.12,
  chunkChars: 1500,
  maxEmbedChars: 24_000,
  shadowMinRuns: 5,
  regressionMargin: 0.15,
  probationRuns: 10,
  archiveAfterDays: 60,
  duplicateThreshold: 0.92,
  maxPendingProposals: 20,
  proposalTtlDays: 30,
  autoMerge: false,
  maxMergesPerRun: 1,
  maxSkillBytes: 64 * 1024,
};

export interface SkillServiceDeps {
  db: Db;
  bus?: EventBus;
  /** Embeddings for the router and duplicate detection; generate() only for opt-in merges. */
  models?: ModelGateway;
  /** Hides skills whose requiresTools are not available to the agent. */
  tools?: Pick<ToolGate, "toolsFor">;
  /** Needed by curate() to know which skills routines use. Without it nothing is archived. */
  scheduler?: Pick<Scheduler, "routines">;
  /** Needed by curate() to know which skills agents carry. Without it nothing is archived. */
  agents?: Pick<AgentRegistry, "list">;
  notifier?: Notifier;
  /** Data home; default TEAMBOT_HOME or ~/.teambot. Skills live in <home>/skills. */
  home?: string;
  /** Built-in skills (read-only); default <repo>/skills. */
  builtinDir?: string;
  /** Default <repo>/prompts/skills. */
  promptsDir?: string;
  /** Used by install() for github/url sources; default globalThis.fetch. */
  fetch?: typeof fetch;
  locale?: Locale;
  now?: () => Date;
  options?: Partial<SkillServiceOptions>;
}

export interface SkillVersion {
  skillId: string;
  version: string;
  status: VersionStatus;
  author: string;
  rationale: string;
  contentHash: string;
  createdAt: string;
  decidedAt?: string;
  note?: string;
}

export interface TriggerEvalResult {
  prompt: string;
  expect: "trigger" | "no-trigger";
  ok: boolean;
  rank?: number;
  score: number;
}

export interface TriggerEvalReport {
  skillId: string;
  passed: number;
  total: number;
  mode: "embedding" | "lexical";
  results: TriggerEvalResult[];
}

export interface CurationProposal {
  id: string;
  kind: "merge" | "improve";
  skillIds: string[];
  reason: string;
  evidence: Record<string, unknown>;
  status: "pending" | "applied" | "dismissed" | "expired";
  note?: string;
  createdAt: string;
  decidedAt?: string;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  body: string;
  requiredForTaskTypes?: string[];
  requiresTools?: string[];
  triggers?: { should?: string[]; shouldNot?: string[] };
}

export type MetaPatch = Partial<Pick<SkillMeta, "pinned" | "status" | "requiredForTaskTypes" | "requiresTools">>;

/**
 * SkillService plus what the engine, curator routine and dashboard need around it.
 */
// CONTRACT-PROPOSAL: move recordOutcome, readReference, indexText and the version/proposal methods into SkillService.
export interface TeamBotSkillService extends SkillService {
  /** Re-reads the skill folders (builtin + TEAMBOT_HOME/skills). Call after files change on disk. */
  refresh(): void;
  /** Engine: a run finished. Attributes the result to every skill version loaded in that run. */
  recordOutcome(runId: string, succeeded: boolean): void;
  /** Third disclosure level: a file under references/, scripts/, assets/ or templates/. */
  readReference(skillId: string, relPath: string): Promise<string>;
  /** Compact Markdown index (level 1) of the offered skills for the system prompt. */
  indexText(offer: { required: string[]; fixed: string[]; suggested: { skillId: string }[] }): string;
  loadsForRun(runId: string): { skillId: string; version: string; at: string }[];
  versions(skillId: string): SkillVersion[];
  diff(skillId: string, fromVersion: string, toVersion: string): string;
  /** User action: makes an old version the active one again (also for pinned skills). */
  restore(skillId: string, version: string): SkillMeta;
  /** User action: activates a proposed/shadow version immediately. */
  promote(skillId: string, version: string): SkillMeta;
  update(skillId: string, patch: MetaPatch): SkillMeta;
  /** Agent-created skill in TEAMBOT_HOME/skills, scanned before it is written. */
  create(input: CreateSkillInput, actor: string): Promise<{ meta?: SkillMeta; scan: SkillScanReport }>;
  scan(skillId: string): ScanReport;
  evalTriggers(skillId: string): Promise<TriggerEvalReport>;
  proposals(status?: CurationProposal["status"]): CurationProposal[];
  /** Merges two duplicate skills after verification (scan + trigger evals of both). */
  applyMerge(proposalId: string, mergedContent?: string): Promise<{ ok: boolean; reasons: string[]; meta?: SkillMeta }>;
  dismissProposal(proposalId: string): void;
  close(): void;
}
