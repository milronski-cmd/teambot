import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isPersonActor,
  newId,
  SkillMeta,
  type AgentDefinition,
  type CreateSkillInput,
  type EventBus,
  type ModelGateway,
  type RunOutcome,
  type SkillAction,
  type SkillFeedback,
  type SkillOffer,
  type SkillScanReport,
  type SkillService,
  type SkillStats,
} from "@teambot/contracts";
import { cosine } from "../../../src/index.ts";
import { iso, type RefCtx } from "./common.ts";

function parseSkillFile(file: string): { front: Record<string, unknown>; body: string } {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { front: {}, body: text };
  const front: Record<string, unknown> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2]!.trim();
    front[kv[1]!] = /^[{["]/.test(raw) ? JSON.parse(raw) : raw;
  }
  return { front, body: m[2]!.trim() };
}

interface Version {
  version: string;
  body: string;
  state: "active" | "shadow" | "superseded" | "rolled-back";
}

interface Load {
  skillId: string;
  version: string;
  at: string;
}

export class RefSkills implements SkillService {
  private skills = new Map<string, { meta: SkillMeta; versions: Version[] }>();
  private loads = new Map<string, Load[]>();
  private outcomes = new Map<string, RunOutcome | "stopped">();
  private fb: SkillFeedback[] = [];
  private bus: EventBus;
  private model: ModelGateway;
  private ctx: RefCtx;

  constructor(bus: EventBus, model: ModelGateway, ctx: RefCtx) {
    this.bus = bus;
    this.model = model;
    this.ctx = ctx;
  }

  private scan(skillId: string): SkillScanReport {
    return { skillId, verdict: "clean", findings: [], scannedAt: iso(this.ctx) } as SkillScanReport;
  }

  private active(id: string): Version {
    const s = this.skills.get(id);
    const v = s?.versions.find((x) => x.state === "active");
    if (!s || !v) throw new Error(`unknown skill ${id}`);
    return v;
  }

  list(): SkillMeta[] {
    return [...this.skills.values()].map((s) => s.meta);
  }

  get(id: string): SkillMeta | undefined {
    return this.skills.get(id)?.meta;
  }

  async install(source: { kind: "github" | "url" | "file"; ref: string }) {
    if (source.kind !== "file") throw new Error("reference skills only install from files");
    const file = source.ref.endsWith(".md") ? source.ref : join(source.ref, "SKILL.md");
    const { front, body } = parseSkillFile(file);
    const tb = ((front.metadata as { teambot?: Record<string, unknown> } | undefined)?.teambot ?? {}) as Record<string, unknown>;
    const meta = SkillMeta.parse({
      id: String(front.name),
      name: String(front.name),
      description: String(front.description ?? ""),
      version: String(tb.version ?? "1.0.0"),
      path: dirname(file),
      source: { kind: "file", url: file },
      trust: "unverified",
      requiredForTaskTypes: tb.requiredForTaskTypes ?? [],
      requiresTools: tb.requiresTools ?? [],
      triggers: tb.triggers ?? { should: [], shouldNot: [] },
      updatedAt: iso(this.ctx),
    });
    this.skills.set(meta.id, { meta, versions: [{ version: meta.version, body, state: "active" }] });
    return { meta, scan: this.scan(meta.id) };
  }

  async create(input: CreateSkillInput, actor: string) {
    const id = input.name.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
    const meta = SkillMeta.parse({
      id,
      name: id,
      description: input.description,
      version: "1",
      path: id,
      source: { kind: isPersonActor(actor) ? "user" : "agent-created" },
      trust: "own-result",
      requiredForTaskTypes: isPersonActor(actor) ? (input.requiredForTaskTypes ?? []) : [],
      requiresTools: input.requiresTools ?? [],
      triggers: { should: input.triggers?.should ?? [], shouldNot: input.triggers?.shouldNot ?? [] },
      status: isPersonActor(actor) ? "active" : "shadow",
      updatedAt: iso(this.ctx),
    });
    this.skills.set(id, { meta, versions: [{ version: "1", body: input.body, state: "active" }] });
    return { meta, scan: this.scan(id) };
  }

  async offer(agent: AgentDefinition, task: { type: string; text: string }): Promise<SkillOffer> {
    const active = this.list().filter((s) => s.status === "active");
    const required = active.filter((s) => s.requiredForTaskTypes.includes(task.type)).map((s) => s.id);
    const fixed = agent.skills.filter((id) => this.skills.has(id) && !required.includes(id));
    const rest = active.filter((s) => !required.includes(s.id) && !fixed.includes(s.id));
    if (rest.length === 0) return { required, fixed, suggested: [] };
    const { vectors } = await this.model.embed([task.text, ...rest.map((s) => `${s.name} ${s.description}`)], { kind: "query" });
    const [tv, ...vs] = vectors;
    const suggested = rest
      .map((s, i) => ({ skillId: s.id, score: cosine(tv!, vs[i]!) }))
      .filter((s) => s.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    return { required, fixed, suggested };
  }

  async load(skillId: string, runId: string, agentId?: string) {
    const s = this.skills.get(skillId);
    if (!s || s.meta.status !== "active") throw new Error(`skill ${skillId} is not available`);
    const v = this.active(skillId);
    const list = this.loads.get(runId) ?? [];
    if (!list.some((l) => l.skillId === skillId)) list.push({ skillId, version: v.version, at: iso(this.ctx) });
    this.loads.set(runId, list);
    this.bus.publish({ type: "run.skill.loaded", runId, ...(agentId ? { agentId } : {}), data: { skillId, version: v.version } });
    return { body: v.body, references: [], version: v.version };
  }

  async body(skillId: string): Promise<string> {
    return this.active(skillId).body;
  }

  loadsForRun(runId: string): Load[] {
    return [...(this.loads.get(runId) ?? [])];
  }

  assertRequiredLoaded(taskType: string, runId: string): { ok: true } | { ok: false; missing: string[] } {
    const loaded = new Set(this.loadsForRun(runId).map((l) => l.skillId));
    const missing = this.list()
      .filter((s) => s.status === "active" && s.requiredForTaskTypes.includes(taskType) && !loaded.has(s.id))
      .map((s) => s.id);
    return missing.length ? { ok: false, missing } : { ok: true };
  }

  feedback(f: Omit<SkillFeedback, "id" | "at">): SkillFeedback {
    const full = { ...f, id: newId("skf"), at: iso(this.ctx) };
    this.fb.push(full);
    this.bus.publish({ type: "skill.feedback", runId: f.runId, agentId: f.agentId, data: { skillId: f.skillId, verdict: f.verdict, reason: f.reason } });
    return full;
  }

  recordOutcome(runId: string, outcome: RunOutcome | "stopped"): void {
    if (!this.outcomes.has(runId)) this.outcomes.set(runId, outcome);
  }

  stats(skillId?: string): SkillStats[] {
    return this.list()
      .filter((s) => !skillId || s.id === skillId)
      .map((s) => {
        const runs = [...this.loads.entries()].filter(([, l]) => l.some((x) => x.skillId === s.id)).map(([runId]) => this.outcomes.get(runId));
        const feedback: SkillStats["feedback"] = {};
        for (const f of this.fb.filter((x) => x.skillId === s.id)) feedback[f.verdict] = (feedback[f.verdict] ?? 0) + 1;
        return {
          skillId: s.id,
          version: s.version,
          loads: runs.length,
          runsSucceeded: runs.filter((o) => o === "succeeded" || o === "nothing-needed").length,
          runsFailed: runs.filter((o) => o === "failed" || o === "partially").length,
          feedback,
        };
      });
  }

  /** A new version waits as shadow; agents keep loading the active one until it is promoted. */
  async proposeVersion(skillId: string, newBody: string, rationale: string): Promise<SkillMeta> {
    const s = this.skills.get(skillId);
    if (!s) throw new Error(`unknown skill ${skillId}`);
    if (newBody.trim() === this.active(skillId).body.trim()) return s.meta;
    for (const v of s.versions) if (v.state === "shadow") v.state = "superseded";
    const version = String(s.versions.length + 1);
    s.versions.push({ version, body: newBody, state: "shadow" });
    this.bus.publish({ type: "skill.version", data: { skillId, version, state: "shadow", reason: rationale } });
    return s.meta;
  }

  async act(skillId: string, action: SkillAction): Promise<SkillMeta> {
    const s = this.skills.get(skillId);
    if (!s) throw new Error(`unknown skill ${skillId}`);
    const set = (patch: Partial<SkillMeta>) => (s.meta = { ...s.meta, ...patch, updatedAt: iso(this.ctx) });
    switch (action) {
      case "enable":
        set({ status: "active" });
        break;
      case "disable":
        set({ status: "disabled" });
        break;
      case "archive":
        set({ status: "archived" });
        break;
      case "pin":
      case "unpin":
        set({ pinned: action === "pin" });
        break;
      case "promote": {
        const shadow = s.versions.find((v) => v.state === "shadow");
        if (!shadow) throw new Error(`skill ${skillId} has no shadow version`);
        this.active(skillId).state = "superseded";
        shadow.state = "active";
        set({ version: shadow.version });
        this.bus.publish({ type: "skill.version", data: { skillId, version: shadow.version, state: "promoted" } });
        break;
      }
      case "rollback": {
        const current = this.active(skillId);
        const previous = s.versions.filter((v) => v.state === "superseded").at(-1);
        if (!previous) throw new Error(`skill ${skillId} has no previous version`);
        current.state = "rolled-back";
        previous.state = "active";
        set({ version: previous.version });
        this.bus.publish({ type: "skill.version", data: { skillId, version: current.version, state: "rolled-back" } });
        break;
      }
    }
    return s.meta;
  }

  async curate() {
    return { merged: 0, archived: 0, proposals: 0 };
  }
}
