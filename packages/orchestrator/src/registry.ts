import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentDefinition,
  AgentStatus,
  newId,
  nowIso,
  ServiceError,
  systemClock,
  Team,
  type ActionKind,
  type AgentRegistry,
  type AgentRuntime,
  type BudgetService,
  type Clock,
  type EventBus,
  type ModelGateway,
  type PolicyDecision,
  type Run,
  type Task,
} from "@teambot/contracts";
import { DocTable, fromJson, paths, toJson, type Db } from "@teambot/store";
import { z } from "zod";
import { AGENT_FILE_SUFFIX, readAgentFields, serializeAgentFile } from "./agent-file.ts";
import { t, type Locale } from "./i18n.ts";
import { parseStructured } from "./output.ts";
import { createPrompts, defaultTemplatesDir, type Prompts } from "./prompts.ts";
import { AgentDraftOutput, jsonSchemaOf } from "./schemas.ts";

/**
 * Durable state AgentStatus is computed from. Read at call time, so the composition root may pass forwarding objects
 * (the runtime and the orchestrator are created after the registry); createOrchestrator binds itself and its runtime
 * and budget through useStatusSources() when they are missing.
 */
export interface AgentStatusSources {
  runtime?: Pick<AgentRuntime, "list">;
  tasks?: { listTasks(filter?: { agentId?: string; status?: Task["status"][] }): Task[] };
  budget?: Pick<BudgetService, "spent" | "allow"> & Partial<Pick<BudgetService, "usage">>;
}

const firstLine = (text: string, max = 120): string => {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** Recent runs looked at for chat questions (an older unanswered question no longer counts). */
const CHAT_QUESTION_RUNS = 50;

/**
 * Chat turns that ended with a question to the person (run paused, outcome "ask-user") and are still the agent's last
 * turn in their thread: nobody answered in that thread since. Newest first. A task's question is the task's own
 * (status "waiting-user"); task runs do not count here.
 */
export function chatQuestions(runtime: Pick<AgentRuntime, "list"> | undefined, agentId: string): Run[] {
  const latest = new Map<string, Run>();
  for (const r of runtime?.list({ agentId, limit: CHAT_QUESTION_RUNS }) ?? []) {
    if (r.threadId && !r.taskId && !latest.has(r.threadId)) latest.set(r.threadId, r);
  }
  return [...latest.values()].filter((r) => r.status === "paused" && r.report?.outcome === "ask-user");
}

export interface AgentRegistryDeps extends AgentStatusSources {
  db: Db;
  /** agent.updated / agent.removed. */
  events?: EventBus;
  /** Needed only for draftAgent. */
  models?: ModelGateway;
  /** Folder with <slug>.agent.md files. Default: TEAMBOT_HOME/agents. */
  agentsDir?: string;
  /** Folder with template *.agent.md files. Default: templates/agents at the repo root. */
  templatesDir?: string;
  promptsDir?: string;
  /** Model for agents created from templates or drafts that do not name one ("role:<ModelRole>" lets routing pick). */
  defaultModel?: string;
  /** Settings.locale: warnings and status details the person reads (CONTRACT-DECISIONS section 16). */
  locale?: () => Locale;
  now?: Clock;
}

export interface TemplateInfo {
  slug: string;
  name: string;
  description: string;
}

export interface SyncReport {
  loaded: number;
  removed: number;
  errors: { file: string; error: string }[];
}

export type AgentVersionReason = "created" | "updated" | "file" | "removed" | "restored";

/** One saved state of an agent definition (newest first in history()). */
export interface AgentVersion {
  version: number;
  agentId: string;
  slug: string;
  reason: AgentVersionReason;
  at: string;
  agent: AgentDefinition;
}

export interface AgentRegistryImpl extends AgentRegistry {
  /** Re-reads the agents folder; files are the source of truth. */
  sync(): SyncReport;
  /** Watches the agents folder and syncs on change. Returns a stop function. */
  watch(): () => void;
  templates(): TemplateInfo[];
  /** Installs the chief-of-staff template when no chief of staff exists yet. */
  ensureChiefOfStaff(): AgentDefinition;
  removeTeam(id: string): void;
  /** Saved definitions of an agent (also of a removed one), newest first. */
  history(idOrSlug: string): AgentVersion[];
  /** Writes an earlier version back as the current definition (a new version with reason "restored"). */
  restore(idOrSlug: string, version: number): AgentDefinition;
  /** Fills status sources that were not passed in the deps (see AgentStatusSources). */
  useStatusSources(sources: AgentStatusSources): void;
}

export const DEFAULT_MODEL = "role:act";
const CHIEF_TEMPLATE = "chief-of-staff";
/** Template slugs come from the API; they must stay inside the templates folder. */
const SLUG = /^[a-z0-9-]+$/;
/** Versions kept per agent. */
const MAX_VERSIONS = 50;

/** A draft may act only after the person approves: every kind that reaches the outside world is on "ask". */
const DRAFT_POLICY: Record<ActionKind, PolicyDecision> = {
  read: "always",
  internal: "always",
  write: "ask",
  publish: "ask",
  "spend-money": "ask",
  "message-people": "ask",
  "system-change": "ask",
};

const DraftJson = z.record(z.string(), z.unknown());
/** A draft never starts above autonomy 2, also when the model proposes 3. */
const capAutonomy = (raw: unknown): unknown => {
  const autonomy = raw && typeof raw === "object" ? (raw as { autonomy?: unknown }).autonomy : undefined;
  return typeof autonomy === "number" && autonomy > 2 ? { ...(raw as object), autonomy: 2 } : raw;
};

const OPEN_TASK: Task["status"][] = ["queued", "running", "waiting-approval", "waiting-user", "blocked", "paused"];

export function createAgentRegistry(deps: AgentRegistryDeps): AgentRegistryImpl {
  const dir = deps.agentsDir ?? paths.agents();
  const templatesDir = deps.templatesDir ?? defaultTemplatesDir();
  const defaultModel = deps.defaultModel ?? DEFAULT_MODEL;
  const now = deps.now ?? systemClock;
  const personLocale = (): Locale => deps.locale?.() ?? "nl";
  const sources: AgentStatusSources = {
    ...(deps.runtime ? { runtime: deps.runtime } : {}),
    ...(deps.tasks ? { tasks: deps.tasks } : {}),
    ...(deps.budget ? { budget: deps.budget } : {}),
  };
  let prompts: Prompts | undefined;
  const getPrompts = () => (prompts ??= createPrompts(deps.promptsDir));
  const agents = new DocTable<AgentDefinition>(deps.db, "orch_agents", (v) => AgentDefinition.parse(v));
  const teamsTable = new DocTable<Team>(deps.db, "orch_teams", (v) => Team.parse(v));
  deps.db.migrate("orchestrator.registry", [
    `CREATE TABLE orch_agent_versions (seq INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, slug TEXT NOT NULL,
       reason TEXT NOT NULL, json TEXT NOT NULL, at TEXT NOT NULL);
     CREATE INDEX orch_agent_versions_agent ON orch_agent_versions(agent_id, seq);
     CREATE INDEX orch_agent_versions_slug ON orch_agent_versions(slug, seq);`,
  ]);

  const fileOf = (slug: string) => join(dir, `${slug}${AGENT_FILE_SUFFIX}`);

  const writeAtomic = (file: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
  };

  const publish = (a: AgentDefinition) => deps.events?.publish({ type: "agent.updated", agentId: a.id, data: a });
  const publishRemoved = (agentId: string) => deps.events?.publish({ type: "agent.removed", agentId, data: { agentId } });

  function recordVersion(a: AgentDefinition, reason: AgentVersionReason): void {
    deps.db.run("INSERT INTO orch_agent_versions (agent_id, slug, reason, json, at) VALUES (?, ?, ?, ?, ?)", [a.id, a.slug, reason, toJson(a), nowIso(now)]);
    deps.db.run(
      "DELETE FROM orch_agent_versions WHERE agent_id = ? AND seq NOT IN (SELECT seq FROM orch_agent_versions WHERE agent_id = ? ORDER BY seq DESC LIMIT ?)",
      [a.id, a.id, MAX_VERSIONS],
    );
  }

  /** Fills what a hand-written file or template may leave out. */
  const complete = (fields: Record<string, unknown>, fallbackSlug?: string): AgentDefinition => {
    const at = nowIso(now);
    return AgentDefinition.parse({
      ...fields,
      id: typeof fields.id === "string" && fields.id.length >= 3 ? fields.id : newId("agt"),
      slug: typeof fields.slug === "string" ? fields.slug : fallbackSlug,
      model: fields.model ?? { primary: defaultModel },
      createdAt: typeof fields.createdAt === "string" ? fields.createdAt : at,
      updatedAt: typeof fields.updatedAt === "string" ? fields.updatedAt : at,
    });
  };

  const same = (a: AgentDefinition | undefined, b: AgentDefinition) => a !== undefined && JSON.stringify(a) === JSON.stringify(b);

  function list(): AgentDefinition[] {
    return agents.all().sort((a, b) => Number(b.isChiefOfStaff) - Number(a.isChiefOfStaff) || a.name.localeCompare(b.name));
  }

  function get(idOrSlug: string): AgentDefinition | undefined {
    return agents.get(idOrSlug) ?? list().find((a) => a.slug === idOrSlug);
  }

  function demoteOtherChiefs(keepId: string) {
    for (const other of agents.all()) {
      if (other.id === keepId || !other.isChiefOfStaff) continue;
      const demoted = AgentDefinition.parse({ ...other, isChiefOfStaff: false, updatedAt: nowIso(now) });
      writeAtomic(fileOf(demoted.slug), serializeAgentFile(demoted));
      agents.put(demoted);
      recordVersion(demoted, "updated");
      publish(demoted);
    }
  }

  function save(input: AgentDefinition, reason: AgentVersionReason): AgentDefinition {
    const prev = agents.get(input.id);
    const clash = list().find((a) => a.slug === input.slug && a.id !== input.id);
    if (clash) throw new ServiceError("agent-slug-taken", 409, `agent slug "${input.slug}" is already used by ${clash.id}`);
    const next = AgentDefinition.parse({ ...input, createdAt: prev?.createdAt ?? input.createdAt ?? nowIso(now), updatedAt: nowIso(now) });
    writeAtomic(fileOf(next.slug), serializeAgentFile(next));
    if (prev && prev.slug !== next.slug) rmSync(fileOf(prev.slug), { force: true });
    agents.put(next);
    recordVersion(next, reason === "updated" && !prev ? "created" : reason);
    if (next.isChiefOfStaff) demoteOtherChiefs(next.id);
    publish(next);
    return next;
  }

  const upsert = (input: AgentDefinition): AgentDefinition => save(input, "updated");

  function remove(id: string): void {
    const a = get(id);
    if (!a) return;
    rmSync(fileOf(a.slug), { force: true });
    agents.delete(a.id);
    recordVersion(a, "removed");
    publishRemoved(a.id);
  }

  function sync(): SyncReport {
    const report: SyncReport = { loaded: 0, removed: 0, errors: [] };
    if (!existsSync(dir)) return report;
    const seen = new Set<string>();
    const failedSlugs = new Set<string>();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(AGENT_FILE_SUFFIX)) continue;
      const slug = name.slice(0, -AGENT_FILE_SUFFIX.length);
      const file = join(dir, name);
      try {
        const fields = readAgentFields(readFileSync(file, "utf8"));
        const needsWriteBack = typeof fields.id !== "string" || fields.model === undefined || typeof fields.createdAt !== "string" || fields.slug !== slug;
        const existing = typeof fields.id === "string" ? undefined : list().find((a) => a.slug === slug);
        const agent = complete({ ...fields, slug, ...(existing ? { id: existing.id, createdAt: existing.createdAt } : {}) });
        if (seen.has(agent.id)) throw new Error(`duplicate agent id ${agent.id}`);
        seen.add(agent.id);
        if (needsWriteBack) writeAtomic(file, serializeAgentFile(agent));
        const prev = agents.get(agent.id);
        if (!same(prev, agent)) {
          if (prev && prev.slug !== agent.slug && existsSync(fileOf(prev.slug)) && fileOf(prev.slug) !== file) {
            throw new Error(`agent id ${agent.id} is also defined in ${prev.slug}${AGENT_FILE_SUFFIX}`);
          }
          agents.put(agent);
          recordVersion(agent, prev ? "file" : "created");
          publish(agent);
        }
        report.loaded++;
      } catch (err) {
        failedSlugs.add(slug);
        report.errors.push({ file: name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    for (const a of agents.all()) {
      // A file with a syntax error keeps its last good definition instead of deleting the agent.
      if (seen.has(a.id) || failedSlugs.has(a.slug)) continue;
      agents.delete(a.id);
      recordVersion(a, "removed");
      publishRemoved(a.id);
      report.removed++;
    }
    for (const e of report.errors) {
      deps.events?.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.agentFile", { file: e.file, error: e.error }) } });
    }
    const chiefs = agents.all().filter((a) => a.isChiefOfStaff);
    if (chiefs.length > 1) {
      deps.events?.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.twoChiefs", { slugs: chiefs.map((c) => c.slug).join(", ") }) } });
    }
    return report;
  }

  function templateFiles(): string[] {
    if (!existsSync(templatesDir)) return [];
    return readdirSync(templatesDir).filter((n) => n.endsWith(AGENT_FILE_SUFFIX)).sort();
  }

  function templates(): TemplateInfo[] {
    return templateFiles().map((name) => {
      const fields = readAgentFields(readFileSync(join(templatesDir, name), "utf8"));
      const slug = name.slice(0, -AGENT_FILE_SUFFIX.length);
      return { slug, name: String(fields.name ?? slug), description: String(fields.description ?? "") };
    });
  }

  function installTemplate(slug: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
    if (!SLUG.test(slug)) throw new ServiceError("invalid-template", 400, `invalid agent template "${slug}"`);
    const targetSlug = overrides.slug ?? slug;
    const existing = get(targetSlug);
    if (existing) return existing;
    const file = join(templatesDir, `${slug}${AGENT_FILE_SUFFIX}`);
    if (!existsSync(file)) throw new ServiceError("template-not-found", 404, `unknown agent template "${slug}"`);
    const fields = readAgentFields(readFileSync(file, "utf8"));
    const chief = chiefOfStaff();
    const agent = complete({
      ...fields,
      ...(chief && !fields.isChiefOfStaff ? { reportsTo: chief.id } : {}),
      ...overrides,
      slug: targetSlug,
    });
    return save(agent, "created");
  }

  function chiefOfStaff(): AgentDefinition | undefined {
    return list().find((a) => a.enabled && a.isChiefOfStaff);
  }

  function ensureChiefOfStaff(): AgentDefinition {
    return chiefOfStaff() ?? installTemplate(CHIEF_TEMPLATE, { isChiefOfStaff: true });
  }

  async function draftAgent(description: string): Promise<AgentDefinition> {
    if (!deps.models) throw new ServiceError("no-model-gateway", 503, "drafting an agent needs a model gateway");
    const p = getPrompts();
    const res = await deps.models.generate({
      role: "plan",
      system: p.render("draft-agent", { colleagues: list().map((a) => `- ${a.slug}: ${a.role}`).join("\n") || "-" }),
      messages: [{ role: "user", parts: [{ type: "text", text: description }] }],
      responseSchema: jsonSchemaOf(AgentDraftOutput),
      temperature: 0.2,
    });
    const parsed = AgentDraftOutput.safeParse(capAutonomy(res.json ?? parseStructured(res.text, DraftJson)));
    if (!parsed.success) throw new ServiceError("draft-invalid", 422, `the model returned no usable agent draft: ${parsed.error.message}`);
    const draft = parsed.data;
    let slug = draft.slug;
    for (let i = 2; get(slug); i++) slug = `${draft.slug}-${i}`;
    const chief = chiefOfStaff();
    return complete({
      slug,
      name: draft.name,
      role: draft.role,
      description: draft.description,
      instructions: draft.instructions,
      skills: draft.skills,
      autonomy: draft.autonomy,
      language: draft.language,
      ...(chief ? { reportsTo: chief.id } : {}),
      access: {
        tools: draft.access.tools,
        sitesAllowed: draft.access.sitesAllowed,
        mayContact: { agents: draft.access.mayContactAgents, user: true, external: false },
        policy: { ...DRAFT_POLICY },
      },
    });
  }

  function watchDir(): () => void {
    mkdirSync(dir, { recursive: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const warn = (err: unknown) => deps.events?.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.agentsFolder", { error: err instanceof Error ? err.message : String(err) }) } });
    const w = watch(dir, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          sync();
        } catch (err) {
          warn(err);
        }
      }, 300);
    });
    w.on("error", warn);
    return () => {
      clearTimeout(timer);
      w.close();
    };
  }

  function teams(): Team[] {
    return teamsTable.all().sort((a, b) => a.name.localeCompare(b.name));
  }

  function upsertTeam(t: Team): Team {
    const prev = teamsTable.get(t.id);
    return teamsTable.put(Team.parse({ ...t, createdAt: prev?.createdAt ?? t.createdAt ?? nowIso(now) }));
  }

  type VersionRow = { seq: number; agent_id: string; slug: string; reason: string; json: string; at: string };
  const toVersion = (r: VersionRow): AgentVersion => ({
    version: r.seq,
    agentId: r.agent_id,
    slug: r.slug,
    reason: r.reason as AgentVersionReason,
    at: r.at,
    agent: AgentDefinition.parse(fromJson(r.json, {})),
  });

  function history(idOrSlug: string): AgentVersion[] {
    const id = get(idOrSlug)?.id ?? deps.db.get<{ agent_id: string }>("SELECT agent_id FROM orch_agent_versions WHERE agent_id = ? OR slug = ? ORDER BY seq DESC LIMIT 1", [idOrSlug, idOrSlug])?.agent_id;
    if (!id) return [];
    return deps.db.all<VersionRow>("SELECT * FROM orch_agent_versions WHERE agent_id = ? ORDER BY seq DESC", [id]).map(toVersion);
  }

  function restore(idOrSlug: string, version: number): AgentDefinition {
    const v = history(idOrSlug).find((x) => x.version === version);
    if (!v) throw new ServiceError("agent-version-not-found", 404, `no version ${version} of agent ${idOrSlug}`);
    const current = agents.get(v.agentId);
    return save({ ...v.agent, createdAt: current?.createdAt ?? v.agent.createdAt }, "restored");
  }

  /** Computed on every read from persisted runs, tasks and spend (see AgentStatus). */
  function status(idOrSlug: string): AgentStatus {
    const a = get(idOrSlug);
    const agentId = a?.id ?? idOrSlug;
    const spentTodayUsd = sources.budget?.spent({ agentId, period: "day" }) ?? 0;
    const used = sources.budget?.usage?.({ agentId, period: "day" });
    const make = (state: AgentStatus["state"], extra: { taskId?: string | undefined; runId?: string | undefined; detail?: string | undefined } = {}) =>
      AgentStatus.parse({
        agentId,
        state,
        spentTodayUsd,
        ...(used ? { tokensToday: used.tokens, turnsToday: used.turns } : {}),
        ...(extra.taskId ? { currentTaskId: extra.taskId } : {}),
        ...(extra.runId ? { currentRunId: extra.runId } : {}),
        ...(extra.detail ? { detail: extra.detail } : {}),
      });
    if (!a) return make("idle");
    if (!a.enabled) return make("paused", { detail: t(personLocale(), "agent.disabled") });
    const runs = sources.runtime?.list({ agentId, status: ["waiting-approval", "running"], limit: 20 }) ?? [];
    const tasks = sources.tasks?.listTasks({ agentId, status: OPEN_TASK }) ?? [];
    const runWaiting = runs.find((r) => r.status === "waiting-approval");
    if (runWaiting) return make("waiting-approval", { runId: runWaiting.id, taskId: runWaiting.taskId });
    const taskWaiting = tasks.find((t) => t.status === "waiting-approval");
    if (taskWaiting) return make("waiting-approval", { taskId: taskWaiting.id });
    const running = runs.find((r) => r.status === "running");
    if (running) return make("working", { runId: running.id, taskId: running.taskId });
    const busy = tasks.find((t) => t.status === "running");
    if (busy) return make("working", { taskId: busy.id });
    if (sources.budget && !sources.budget.allow(agentId)) return make("over-budget");
    const asking = tasks.find((t) => t.status === "waiting-user");
    if (asking) return make("waiting-user", { taskId: asking.id, detail: asking.title });
    const question = chatQuestions(sources.runtime, agentId)[0];
    if (question) return make("waiting-user", { runId: question.id, detail: firstLine(question.report?.question?.text || question.report?.summary || question.output || "") });
    const paused = tasks.find((t) => t.status === "paused");
    if (paused) return make("paused", { taskId: paused.id, detail: paused.title });
    const last = (sources.runtime?.list({ agentId, limit: 3 }) ?? []).sort((x, y) => y.startedAt.localeCompare(x.startedAt))[0];
    if (last?.status === "failed" && last.report?.reason !== "interrupted") return make("error", { runId: last.id, taskId: last.taskId, detail: last.error });
    return make("idle");
  }

  sync();

  return {
    list,
    get,
    upsert,
    remove,
    chiefOfStaff,
    teams,
    upsertTeam,
    removeTeam: (id) => void teamsTable.delete(id),
    status,
    sync,
    watch: watchDir,
    templates,
    installTemplate,
    ensureChiefOfStaff,
    draftAgent,
    history,
    restore,
    useStatusSources(s) {
      if (s.runtime && !sources.runtime) sources.runtime = s.runtime;
      if (s.tasks && !sources.tasks) sources.tasks = s.tasks;
      if (s.budget && !sources.budget) sources.budget = s.budget;
    },
  };
}
