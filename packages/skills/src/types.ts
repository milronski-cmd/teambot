import type {
  AgentRegistry, Clock, EventBus, Locale, ModelGateway, Notifier, Scheduler, SkillMeta, SkillScanReport, SkillService, ToolGate,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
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
  /**
   * A shadow that does worse is rejected once the difference is significant (one-sided two-proportion z-test at
   * this z), or when both versions reached shadowMaxRuns without the shadow catching up.
   */
  shadowRejectZ: number;
  shadowMaxRuns: number;
  /** Negative skill_feedback (distinct runs) on a shadow version that stops it early, see feedback(). */
  shadowStopNegatives: number;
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
  /** curate() deletes loads, outcomes, feedback, old scans, rejected versions and settled proposals older than this. */
  retentionDays: number;
  /** GitHub repos (owner/repo) whose skills count as official: a "warn" scan does not quarantine them. */
  trustedRepos: string[];
  /** Debounce of the folder watcher (watch()). */
  watchDebounceMs: number;
}

export const DEFAULT_OPTIONS: SkillServiceOptions = {
  suggestCount: 3,
  minEmbeddingScore: 0.3,
  minLexicalScore: 0.12,
  chunkChars: 1500,
  maxEmbedChars: 24_000,
  shadowMinRuns: 5,
  shadowRejectZ: 1.2816,
  shadowMaxRuns: 30,
  shadowStopNegatives: 2,
  regressionMargin: 0.15,
  probationRuns: 10,
  archiveAfterDays: 60,
  duplicateThreshold: 0.92,
  maxPendingProposals: 20,
  proposalTtlDays: 30,
  autoMerge: false,
  maxMergesPerRun: 1,
  maxSkillBytes: 64 * 1024,
  retentionDays: 365,
  trustedRepos: ["anthropics/skills", "openai/skills", "huggingface/skills"],
  watchDebounceMs: 500,
};

export interface SkillServiceDeps {
  db: Db;
  /** Data home (TEAMBOT_HOME); skills live in <home>/skills. Passed by the composition root. */
  home: string;
  bus?: EventBus;
  /** Embeddings for the router and duplicate detection; generate() only for opt-in merges. */
  models?: ModelGateway;
  /** Hides skills whose requiresTools are not available to the agent. */
  tools?: Pick<ToolGate, "toolsFor">;
  /** Needed by curate() to know which skills routines use. Without it nothing is archived. */
  scheduler?: Pick<Scheduler, "routines">;
  /** Needed by curate() to know which skills agents carry. Without it nothing is archived. */
  agents?: Pick<AgentRegistry, "list">;
  notifier?: Pick<Notifier, "notify">;
  /** Built-in skills (read-only): `<resourcesDir>/skills`; default the repo's skills/ folder. */
  builtinDir?: string;
  /** Default <repo>/prompts/skills. */
  promptsDir?: string;
  /** Used by install() for github/url/skills.sh/ClawHub sources; default globalThis.fetch. */
  fetch?: typeof fetch;
  /** Optional GitHub token (raises the API limit from 60 to 5000 calls per hour); sent only to GitHub hosts. */
  githubToken?: () => string | undefined | Promise<string | undefined>;
  /**
   * Settings.locale: a getter, read each time a text is written (a fixed value is fine for tests). The language of
   * notifications, system messages and errors this package writes for the person (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: Locale | (() => Locale);
  now?: Clock;
  options?: Partial<SkillServiceOptions>;
}

export interface SkillVersion {
  skillId: string;
  version: string;
  status: VersionStatus;
  author: string;
  rationale: string;
  contentHash: string;
  /** Files besides SKILL.md stored with this version (paths), when the version came from a folder. */
  files: string[];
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

export type MetaPatch = Partial<Pick<SkillMeta, "pinned" | "status" | "requiredForTaskTypes" | "requiresTools">>;

/** One hit of a catalog search (skills.sh, ClawHub); `ref` installs it with install({ kind: "url", ref }). */
export interface CatalogHit {
  catalog: "skills.sh" | "clawhub";
  ref: string;
  name: string;
  description: string;
  installs?: number;
}

/** A catalog skill tested against an installed one without installing it (see compareCandidate). */
export interface CandidateReport {
  ref: string;
  against: string;
  scan: SkillScanReport;
  /** Trigger evals of the installed skill, run with the candidate in its place. */
  candidate: { passed: number; total: number };
  current: { passed: number; total: number };
  /** True when the candidate scans clean, passes at least as many trigger evals and at least one exists. */
  better: boolean;
  name?: string;
  description?: string;
}

/**
 * SkillService plus what the composition root, the curator routine and the dashboard need around it.
 */
export interface TeamBotSkillService extends SkillService {
  /** Re-reads the skill folders (builtin + TEAMBOT_HOME/skills). Called at start and by watch(). */
  refresh(): void;
  /** Watches both skill folders and calls refresh() after changes (debounced). Returns the stop function. */
  watch(): () => void;
  /**
   * Third disclosure level: a file under references/, scripts/, assets/ or templates/. With runId, the file of the
   * version that run loaded (a shadow version may ship other files than the active one).
   */
  readReference(skillId: string, relPath: string, runId?: string): Promise<string>;
  /** Compact Markdown index (level 1) of the offered skills for the system prompt. */
  indexText(offer: { required: string[]; fixed: string[]; suggested: { skillId: string }[] }): string;
  versions(skillId: string): SkillVersion[];
  diff(skillId: string, fromVersion: string, toVersion: string): string;
  /** Person action: makes an old version (with its files) the active one again, also for pinned skills. */
  restore(skillId: string, version: string): SkillMeta;
  /** Person action: activates a proposed/shadow version immediately. */
  promote(skillId: string, version: string): SkillMeta;
  update(skillId: string, patch: MetaPatch): SkillMeta;
  scan(skillId: string): SkillScanReport;
  evalTriggers(skillId: string): Promise<TriggerEvalReport>;
  proposals(status?: CurationProposal["status"]): CurationProposal[];
  /** Merges two duplicate skills after verification (scan + trigger evals of both). */
  applyMerge(proposalId: string, mergedContent?: string): Promise<{ ok: boolean; reasons: string[]; meta?: SkillMeta }>;
  dismissProposal(proposalId: string): void;
  /** Searches the skills.sh and ClawHub catalogs (network; failures of one catalog are skipped). */
  searchCatalog(query: string, limit?: number): Promise<CatalogHit[]>;
  /** Fetches and scans a catalog/GitHub/URL skill into a staging folder and runs an installed skill's trigger evals on it. */
  compareCandidate(source: { kind: "github" | "url" | "file"; ref: string }, againstSkillId: string): Promise<CandidateReport>;
  close(): void;
}
