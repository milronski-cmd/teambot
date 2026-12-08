import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinition, AgentStatus, newId, nowIso, Team, type AgentRegistry, type EventBus, type ModelGateway } from "@teambot/contracts";
import { DocTable, paths, type Db } from "@teambot/store";
import { AGENT_FILE_SUFFIX, parseAgentFile, readAgentFields, serializeAgentFile } from "./agent-file.ts";
import { createPrompts, defaultTemplatesDir, type Prompts } from "./prompts.ts";
import { AgentDraftOutput, jsonSchemaOf } from "./schemas.ts";

export interface AgentRegistryDeps {
  db: Db;
  events?: EventBus;
  /** Needed only for draftAgent. */
  models?: ModelGateway;
  /** Folder with <slug>.agent.md files. Default: TEAMBOT_HOME/agents. */
  agentsDir?: string;
  /** Folder with template *.agent.md files. Default: templates/agents at the repo root. */
  templatesDir?: string;
  promptsDir?: string;
  /**
   * Model for agents created from templates or drafts that do not name one.
   * CONTRACT-PROPOSAL: "role:<ModelRole>" means "let routing pick the model for this role".
   */
  defaultModel?: string;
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

/** CONTRACT-PROPOSAL: templates(), installTemplate() and draftAgent() on AgentRegistry (the API has /templates and /agents/draft). */
export interface AgentRegistryImpl extends AgentRegistry {
  /** Re-reads the agents folder; files are the source of truth. */
  sync(): SyncReport;
  /** Watches the agents folder and syncs on change. Returns a stop function. */
  watch(): () => void;
  templates(): TemplateInfo[];
  /** Creates an agent from a template (not saved twice: a slug that exists is returned as is). */
  installTemplate(slug: string, overrides?: Partial<AgentDefinition>): AgentDefinition;
  /** Installs the chief-of-staff template when no chief of staff exists yet. */
  ensureChiefOfStaff(): AgentDefinition;
  /** Turns a plain description into an agent definition to review; nothing is saved. */
  draftAgent(description: string): Promise<AgentDefinition>;
  removeTeam(id: string): void;
}

export const DEFAULT_MODEL = "role:act";
const CHIEF_TEMPLATE = "chief-of-staff";
/** Template slugs come from the API; they must stay inside the templates folder. */
const SLUG = /^[a-z0-9-]+$/;

export function createAgentRegistry(deps: AgentRegistryDeps): AgentRegistryImpl {
  const dir = deps.agentsDir ?? paths.agents();
  const templatesDir = deps.templatesDir ?? defaultTemplatesDir();
  const defaultModel = deps.defaultModel ?? DEFAULT_MODEL;
  let prompts: Prompts | undefined;
  const getPrompts = () => (prompts ??= createPrompts(deps.promptsDir));
  const agents = new DocTable<AgentDefinition>(deps.db, "orch_agents", (v) => AgentDefinition.parse(v));
  const teamsTable = new DocTable<Team>(deps.db, "orch_teams", (v) => Team.parse(v));
  const statuses = new Map<string, AgentStatus>();

  const fileOf = (slug: string) => join(dir, `${slug}${AGENT_FILE_SUFFIX}`);

  const writeAtomic = (file: string, text: string) => {
    mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, "utf8");
    renameSync(tmp, file);
  };

  const publish = (a: AgentDefinition) => deps.events?.publish({ type: "agent.updated", agentId: a.id, data: a });

  /** Fills what a hand-written file or template may leave out. */
  const complete = (fields: Record<string, unknown>, fallbackSlug?: string): AgentDefinition => {
    const now = nowIso();
    return AgentDefinition.parse({
      ...fields,
      id: typeof fields.id === "string" && fields.id.length >= 3 ? fields.id : newId("agt"),
      slug: typeof fields.slug === "string" ? fields.slug : fallbackSlug,
      model: fields.model ?? { primary: defaultModel },
      createdAt: typeof fields.createdAt === "string" ? fields.createdAt : now,
      updatedAt: typeof fields.updatedAt === "string" ? fields.updatedAt : now,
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
      const demoted = AgentDefinition.parse({ ...other, isChiefOfStaff: false, updatedAt: nowIso() });
      writeAtomic(fileOf(demoted.slug), serializeAgentFile(demoted));
      agents.put(demoted);
      publish(demoted);
    }
  }

  function upsert(input: AgentDefinition): AgentDefinition {
    const prev = agents.get(input.id);
    const clash = list().find((a) => a.slug === input.slug && a.id !== input.id);
    if (clash) throw new Error(`agent slug "${input.slug}" is already used by ${clash.id}`);
    const next = AgentDefinition.parse({ ...input, createdAt: prev?.createdAt ?? input.createdAt ?? nowIso(), updatedAt: nowIso() });
    writeAtomic(fileOf(next.slug), serializeAgentFile(next));
    if (prev && prev.slug !== next.slug) rmSync(fileOf(prev.slug), { force: true });
    agents.put(next);
    if (next.isChiefOfStaff) demoteOtherChiefs(next.id);
    publish(next);
    return next;
  }

  function remove(id: string): void {
    const a = get(id);
    if (!a) return;
    rmSync(fileOf(a.slug), { force: true });
    agents.delete(a.id);
    statuses.delete(a.id);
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
      report.removed++;
    }
    for (const e of report.errors) {
      deps.events?.publish({ type: "system", data: { level: "warn", message: `agent file ${e.file}: ${e.error}` } });
    }
    const chiefs = agents.all().filter((a) => a.isChiefOfStaff);
    if (chiefs.length > 1) {
      deps.events?.publish({ type: "system", data: { level: "warn", message: `more than one chief of staff: ${chiefs.map((c) => c.slug).join(", ")}` } });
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
    if (!SLUG.test(slug)) throw new Error(`unknown agent template "${slug}"`);
    const targetSlug = overrides.slug ?? slug;
    const existing = get(targetSlug);
    if (existing) return existing;
    const file = join(templatesDir, `${slug}${AGENT_FILE_SUFFIX}`);
    if (!existsSync(file)) throw new Error(`unknown agent template "${slug}"`);
    const fields = readAgentFields(readFileSync(file, "utf8"));
    const chief = chiefOfStaff();
    const agent = complete({
      ...fields,
      ...(chief && !fields.isChiefOfStaff ? { reportsTo: chief.id } : {}),
      ...overrides,
      slug: targetSlug,
    });
    return upsert(agent);
  }

  function chiefOfStaff(): AgentDefinition | undefined {
    const all = list().filter((a) => a.enabled);
    return all.find((a) => a.isChiefOfStaff);
  }

  function ensureChiefOfStaff(): AgentDefinition {
    return chiefOfStaff() ?? installTemplate(CHIEF_TEMPLATE, { isChiefOfStaff: true });
  }

  async function draftAgent(description: string): Promise<AgentDefinition> {
    if (!deps.models) throw new Error("draftAgent needs a model gateway");
    const p = getPrompts();
    const res = await deps.models.generate({
      role: "plan",
      system: p.render("draft-agent", { colleagues: list().map((a) => `- ${a.slug}: ${a.role}`).join("\n") || "-" }),
      messages: [{ role: "user", parts: [{ type: "text", text: description }] }],
      responseSchema: jsonSchemaOf(AgentDraftOutput),
      temperature: 0.2,
    });
    const draft = AgentDraftOutput.parse(res.json ?? JSON.parse(res.text));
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
      },
    });
  }

  function watchDir(): () => void {
    mkdirSync(dir, { recursive: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const warn = (err: unknown) => deps.events?.publish({ type: "system", data: { level: "warn", message: `agents folder: ${err instanceof Error ? err.message : String(err)}` } });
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
    return teamsTable.put(Team.parse({ ...t, createdAt: prev?.createdAt ?? t.createdAt ?? nowIso() }));
  }

  function status(id: string): AgentStatus {
    const a = get(id);
    const agentId = a?.id ?? id;
    return statuses.get(agentId) ?? AgentStatus.parse({ agentId, state: a && !a.enabled ? "paused" : "idle" });
  }

  deps.events?.subscribe(
    (e) => {
      if (e.type === "agent.status") statuses.set(e.data.agentId, e.data);
      else if (e.type === "run.started") {
        statuses.set(e.data.agentId, AgentStatus.parse({ ...status(e.data.agentId), state: "working", currentRunId: e.data.id, currentTaskId: e.data.taskId }));
      } else if (e.type === "run.finished") {
        const cur = status(e.data.agentId);
        if (cur.currentRunId === e.data.id || cur.state === "working") {
          statuses.set(e.data.agentId, AgentStatus.parse({ agentId: e.data.agentId, state: e.data.status === "failed" ? "error" : "idle", spentTodayUsd: cur.spentTodayUsd, ...(e.data.error ? { detail: e.data.error } : {}) }));
        }
      }
    },
    (e) => e.type === "agent.status" || e.type === "run.started" || e.type === "run.finished",
  );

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
  };
}
