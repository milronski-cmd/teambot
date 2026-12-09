import { actor, errorStatus, ServiceError, type LearningAction, type LearningProposal, type MemoryDraft, type MemoryScope, type SkillVersionState } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { t } from "./i18n.ts";
import { taskKeyOf } from "./reflect.ts";
import { applyEdits, parseSkillMd } from "./skillpatch.ts";
import type { Activation, ProposalExtra, StoredProposal } from "./store.ts";
import { t } from "./i18n.ts";

const ACTOR = actor.system("knowledge");

export interface SkillVersionEvent {
  skillId: string;
  version: string;
  state: SkillVersionState;
  reason?: string;
}

export interface Learning {
  /**
   * New proposals: memory, lesson and skill-patch are activated at once when the agent's policy for "internal"
   * actions is "always" (the default); otherwise, and always for new-skill, they wait for the person (approve). A
   * skill-patch from a run also waits until patches to that skill came from more than one task
   * (limits.skillPatchMinTasks): one task is too little evidence to change how every later task is done.
   */
  settle(proposals: LearningProposal[]): Promise<LearningProposal[]>;
  act(id: string, action: LearningAction): Promise<LearningProposal>;
  /** Mirrors the skills service's verdict on versions this package handed over. */
  onSkillVersion(e: SkillVersionEvent): void;
}

const conflict = (code: string, message: string) => new ServiceError(code, 409, message);

/** "private:<agentId>", "team:<teamId>" or "global"; anything else is the proposing agent's private memory. */
export function parseScope(target: string | undefined, agentId: string): MemoryScope {
  const [level, id] = (target ?? "").split(/:(.*)/s);
  if (level === "team" && id) return { level: "team", teamId: id };
  if (level === "global") return { level: "global" };
  if (level === "private" && id) return { level: "private", agentId: id };
  return { level: "private", agentId };
}

export function createLearning(ctx: Ctx): Learning {
  const { store } = ctx;
  const locks = new Map<string, Promise<unknown>>();
  /** Skill ids with a proposeVersion call in flight -> skill.version events seen during it. */
  const observing = new Map<string, SkillVersionEvent[]>();

  const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  };

  const save = (p: LearningProposal, extra: ProposalExtra): LearningProposal => store.updateProposal(p, extra);
  const activation = (extra: ProposalExtra, a: Omit<Activation, "at">): ProposalExtra => ({ ...extra, activation: { ...extra.activation, ...a, at: ctx.nowIso() } });

  const memoryService = () => {
    const m = ctx.deps.memory;
    if (!m) throw conflict("not-wired", "The memory service is not available");
    return m;
  };
  const skillService = () => {
    const s = ctx.deps.skills;
    if (!s) throw conflict("not-wired", "The skills service is not available");
    return s;
  };

  async function activate(sp: StoredProposal): Promise<LearningProposal> {
    const { proposal: p, extra } = sp;
    if (p.kind === "memory" || p.kind === "lesson") {
      const memory = memoryService();
      const at = ctx.nowIso();
      const draft: MemoryDraft = {
        kind: p.kind === "lesson" ? "lesson" : "fact",
        scope: parseScope(p.target, p.agentId),
        title: p.title,
        content: p.diff,
        source:
          p.source === "forwarded" && extra.sourceUrl
            ? { kind: "web", url: extra.sourceUrl, ref: p.id, title: p.title, at }
            : { kind: "agent", ref: p.runId ? `run:${p.runId}` : p.id, title: p.title, at },
        confidence: 0.7,
        tags: ["learning", `learning:${p.id}`],
      };
      // The same lesson from another run (two runs of one task reflect alike) is not stored twice.
      const res = memory.remember ? await memory.remember(draft, ACTOR) : { item: memory.write(draft, ACTOR), stored: true };
      if (!res.stored) return save({ ...p, status: "rejected" }, activation(extra, { memoryItemId: res.item.id, note: t(ctx.personLanguage(), "learning.alreadyKnown", { id: res.item.id }) }));
      return save({ ...p, status: "active" }, activation(extra, { memoryItemId: res.item.id }));
    }

    if (p.kind === "skill-patch") {
      const skills = skillService();
      if (!ctx.deps.events) throw conflict("not-wired", "Skill patches need the event bus to follow the skills service's verdict");
      const skillId = p.target;
      if (!skillId) throw conflict("invalid", `Proposal ${p.id} names no skill`);
      return withLock(`skill:${skillId}`, async () => {
        const body = await skills.body(skillId);
        const next = extra.edits ? applyEdits(body, extra.edits) : undefined;
        if (next === undefined) throw conflict("skill-changed", `Skill ${skillId} changed since this proposal was made; its edits no longer apply`);
        const seen: SkillVersionEvent[] = [];
        observing.set(skillId, seen);
        try {
          await skills.proposeVersion(skillId, next, p.rationale);
        } finally {
          observing.delete(skillId);
        }
        const last = seen.at(-1);
        if (!last) return save({ ...p, status: "rejected" }, activation(extra, { skillId, note: "the skills service did not take a new version" }));
        const base = activation(extra, { skillId, skillVersion: last.version, ...(last.reason ? { note: last.reason } : {}) });
        if (last.state === "promoted") return save({ ...p, status: "active", testResult: "passed" }, base);
        if (last.state === "rejected") return save({ ...p, status: "rejected", testResult: "failed" }, base);
        // shadow: the skills service tests it against the current version; proposed: it waits for review on the skill.
        return save({ ...p, status: "shadow" }, last.state === "proposed" ? { ...base, activation: { ...base.activation!, note: last.reason ?? "waits for review in skills" } } : base);
      });
    }

    const skills = skillService();
    const parsed = parseSkillMd(p.diff);
    if (!parsed) throw conflict("invalid", `Proposal ${p.id} is not a valid SKILL.md`);
    const res = await skills.create({ name: parsed.name, description: parsed.description, body: parsed.body }, ACTOR);
    if (!res.meta) {
      const blocked = res.scan.findings.map((f) => f.ruleId ?? f.rule).join(", ");
      return save({ ...p, status: "rejected", testResult: "failed" }, activation(extra, { note: `scan ${res.scan.verdict}${blocked ? `: ${blocked}` : ""}` }));
    }
    const meta = res.meta;
    const base = activation(extra, { skillId: meta.id, skillVersion: meta.version });
    if (meta.status === "active") return save({ ...p, status: "active" }, base);
    if (meta.status === "shadow" || meta.status === "quarantine") return save({ ...p, status: "shadow" }, base);
    return save({ ...p, status: "rejected" }, base);
  }

  const load = (id: string): StoredProposal => {
    const sp = store.proposal(id);
    if (!sp) throw new ServiceError("not-found", 404, `Unknown learning proposal ${id}`);
    return sp;
  };

  async function reject(sp: StoredProposal): Promise<LearningProposal> {
    const { proposal: p, extra } = sp;
    if (p.status === "proposed") return save({ ...p, status: "rejected" }, extra);
    if (p.status === "shadow" && p.kind === "new-skill" && extra.activation?.skillId) {
      await skillService().act(extra.activation.skillId, "archive");
      return save({ ...p, status: "rejected" }, activation(extra, { note: "archived on rejection" }));
    }
    if (p.status === "shadow") {
      throw conflict("in-shadow", `The skills service is testing this version of ${p.target ?? "the skill"}; it promotes or rejects it on results`);
    }
    throw conflict("invalid-state", `Proposal ${p.id} is ${p.status}; only proposed proposals can be rejected`);
  }

  async function rollback(sp: StoredProposal): Promise<LearningProposal> {
    const { proposal: p, extra } = sp;
    if (p.status !== "active") throw conflict("invalid-state", `Proposal ${p.id} is ${p.status}; only active proposals can be rolled back`);
    const a = extra.activation;
    if (p.kind === "memory" || p.kind === "lesson") {
      if (!a?.memoryItemId) throw conflict("invalid-state", `Proposal ${p.id} has no memory item to forget`);
      try {
        memoryService().forget(a.memoryItemId, ACTOR);
      } catch (err) {
        if (errorStatus(err) !== 404) throw err;
      }
    } else if (p.kind === "skill-patch") {
      const skills = skillService();
      if (!a?.skillId) throw conflict("invalid-state", `Proposal ${p.id} has no skill version to roll back`);
      const current = skills.get(a.skillId);
      if (a.skillVersion && current && current.version !== a.skillVersion) {
        throw conflict("superseded", `Skill ${a.skillId} is at version ${current.version} now; roll that back on the skill itself`);
      }
      await skills.act(a.skillId, "rollback");
    } else {
      if (!a?.skillId) throw conflict("invalid-state", `Proposal ${p.id} has no skill to archive`);
      await skillService().act(a.skillId, "archive");
    }
    return save({ ...p, status: "rolled-back" }, activation(extra, { note: "rolled back" }));
  }

  /** Distinct tasks behind the live patches to this skill (the proposal itself and their support included). */
  const tasksBehind = (skillId: string): number => {
    const since = new Date(ctx.now().getTime() - ctx.limits.proposalTtlDays * 86_400_000).toISOString();
    const live = store.skillPatchesFor(skillId, since).filter((sp) => sp.proposal.status !== "rejected" && sp.proposal.status !== "rolled-back");
    return new Set(live.flatMap((sp) => [taskKeyOf(sp.extra.taskId, sp.proposal.runId) ?? sp.proposal.id, ...(sp.extra.support ?? [])])).size;
  };

  return {
    async settle(proposals) {
      const out: LearningProposal[] = [];
      for (const p of proposals) {
        if (p.kind === "new-skill" || ctx.internalPolicy(p.agentId) !== "always") {
          out.push(p);
          continue;
        }
        if (p.kind === "skill-patch" && p.source === "run" && p.target && tasksBehind(p.target) < ctx.limits.skillPatchMinTasks) {
          const sp = load(p.id);
          out.push(save(sp.proposal, activation(sp.extra, { note: t(ctx.personLanguage(), "learning.waitsForSecondTask", { skill: p.target }) })));
          continue;
        }
        try {
          out.push(await withLock(`proposal:${p.id}`, () => activate(load(p.id))));
        } catch (err) {
          const status = errorStatus(err);
          const code = (err as { code?: unknown }).code;
          if (status >= 400 && status < 500 && code !== "not-wired") {
            const sp = load(p.id);
            out.push(save({ ...sp.proposal, status: "rejected" }, activation(sp.extra, { note: err instanceof Error ? err.message : String(err) })));
          } else {
            if (code !== "not-wired") ctx.warn(t(ctx.personLanguage(), "warn.learningNotActivated", { id: p.id, kind: p.kind, error: err instanceof Error ? err.message : String(err) }));
            out.push(load(p.id).proposal);
          }
        }
      }
      return out;
    },

    act(id, action) {
      return withLock(`proposal:${id}`, async () => {
        const sp = load(id);
        if (action === "approve") {
          if (sp.proposal.status !== "proposed" && sp.proposal.status !== "rejected") {
            throw conflict("invalid-state", `Proposal ${id} is ${sp.proposal.status}; only proposed or rejected proposals can be approved`);
          }
          return activate(sp);
        }
        if (action === "reject") return reject(sp);
        return rollback(sp);
      });
    },

    onSkillVersion(e) {
      const watching = observing.get(e.skillId);
      if (watching) {
        if (e.state === "proposed" || e.state === "shadow" || e.state === "rejected" || e.state === "promoted") watching.push(e);
        return;
      }
      const next: Partial<Record<SkillVersionState, Pick<LearningProposal, "status" | "testResult">>> = {
        promoted: { status: "active", testResult: "passed" },
        rejected: { status: "rejected", testResult: "failed" },
        "rolled-back": { status: "rolled-back", testResult: "failed" },
      };
      const change = next[e.state];
      if (!change) return;
      for (const sp of store.proposalsForSkill(e.skillId)) {
        if (sp.extra.activation?.skillVersion !== e.version || sp.proposal.status === change.status) continue;
        save({ ...sp.proposal, ...change }, activation(sp.extra, e.reason ? { note: e.reason } : {}));
      }
    },
  };
}
