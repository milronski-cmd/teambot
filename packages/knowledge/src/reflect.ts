import { z } from "zod";
import { newId, type AgentDefinition, type ChatMessage, type LearningProposal, type Run } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { generateJson } from "./model.ts";
import { applyEdits, composeSkillMd, renderEdits, skillSlug, stripFrontMatter } from "./skillpatch.ts";
import type { ProposalExtra } from "./store.ts";
import { clip, jaccard, normalizeForHash, sha256 } from "./text.ts";

export const ProposalDraft = z.object({
  kind: z.enum(["memory", "lesson", "skill-patch", "new-skill"]),
  title: z.string().min(3).max(200),
  /** memory/lesson: the text to remember; new-skill: the skill's Markdown body. */
  diff: z.string().max(8000).optional(),
  rationale: z.string().min(3).max(2000),
  /** A short exact quote from the source material that grounds the proposal. */
  evidence: z.string().min(1).max(600),
  /** memory/lesson: who should see it. */
  scope: z.enum(["private", "team", "global"]).optional(),
  /** skill-patch: the skill and exact find/replace edits on its body. */
  skillId: z.string().optional(),
  edits: z
    .array(z.object({ find: z.string().min(1).max(4000), replace: z.string().max(8000) }))
    .max(10)
    .optional(),
  /** new-skill: kebab-case name and a one-sentence "what it does and when to use it". */
  skillName: z.string().max(80).optional(),
  description: z.string().max(1024).optional(),
});
export type ProposalDraft = z.infer<typeof ProposalDraft>;

const ReflectOut = z.object({ proposals: z.array(ProposalDraft).max(10) });
const ReflectAccept = z.object({ proposals: z.array(z.unknown()).prefault([]) });

const SKILL_BODY_CHARS = 6000;
const MAX_SKILLS_SHOWN = 3;

/** Valid drafts only; a malformed entry is dropped instead of voiding the whole answer. */
export function validDrafts(raw: unknown[]): ProposalDraft[] {
  return raw.flatMap((p) => {
    const r = ProposalDraft.safeParse(p);
    return r.success ? [r.data] : [];
  });
}

export interface TranscriptStats {
  messages: number;
  userMessages: number;
  toolCalls: number;
  toolErrors: number;
  chars: number;
}

export function transcriptStats(transcript: ChatMessage[]): TranscriptStats {
  const s: TranscriptStats = { messages: transcript.length, userMessages: 0, toolCalls: 0, toolErrors: 0, chars: 0 };
  for (const m of transcript) {
    if (m.role === "user" && m.parts.some((p) => p.type === "text" && p.text.trim())) s.userMessages++;
    for (const p of m.parts) {
      if (p.type === "text") s.chars += p.text.length;
      else if (p.type === "tool-call") s.toolCalls++;
      else if (p.type === "tool-result") {
        if (p.isError) s.toolErrors++;
        s.chars += Math.min(2000, safeJson(p.output).length);
      }
    }
  }
  return s;
}

const UNFINISHED = new Set<Run["status"]>(["running", "waiting-approval"]);

/**
 * Code-level gate before any model call. A successful run with one request, no tool errors and little work has
 * nothing to teach; reflecting on it would only invent lessons.
 */
export function reflectionGate(run: Run, s: TranscriptStats): { reflect: true } | { reflect: false; reason: string } {
  if (UNFINISHED.has(run.status) || !run.endedAt) return { reflect: false, reason: "unfinished" };
  // A paused run asked the person or hit a budget; the task goes on in a new run, which is reflected on instead.
  if (run.status === "paused") return { reflect: false, reason: "paused" };
  if (s.messages === 0) return { reflect: false, reason: "empty" };
  if (run.status === "succeeded" && s.toolErrors === 0 && s.userMessages <= 1 && s.toolCalls <= 3 && s.chars < 6000) {
    return { reflect: false, reason: "trivial-success" };
  }
  return { reflect: true };
}

function safeJson(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}

/** Compact numbered transcript; long transcripts keep the start and the end. */
export function renderTranscript(transcript: ChatMessage[], maxChars = 30_000): string {
  const lines: string[] = [];
  transcript.forEach((m, i) => {
    for (const p of m.parts) {
      if (p.type === "text" && p.text.trim()) lines.push(`[${i}] ${m.role}: ${clip(p.text.trim(), 3000)}`);
      else if (p.type === "tool-call") lines.push(`[${i}] tool-call ${p.toolId} ${clip(safeJson(p.input), 800)}`);
      else if (p.type === "tool-result") lines.push(`[${i}] tool-result ${p.toolId}${p.isError ? " (error)" : ""}: ${clip(safeJson(p.output), 1500)}`);
    }
  });
  const text = lines.join("\n");
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.3);
  return `${text.slice(0, head)}\n[…]\n${text.slice(text.length - (maxChars - head))}`;
}

const squash = (s: string) => normalizeForHash(s).replace(/["'“”‘’`]/g, "");

/** The quote must really occur in the material the model saw (whitespace/quotes/case ignored). */
export function isGrounded(evidence: string, material: string): boolean {
  const q = squash(evidence).replace(/^\[\d+\]\s*/, "");
  return q.length >= 12 && squash(material).includes(q);
}

export function dedupeKey(kind: string, title: string): string {
  return sha256(`${kind}\n${normalizeForHash(title)}`).slice(0, 24);
}

/** Bodies of the given skills that the skills service can show; skills it cannot show are left out. */
export async function skillBodies(ctx: Ctx, skillIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const skills = ctx.deps.skills;
  if (!skills) return out;
  for (const id of skillIds) {
    try {
      out.set(id, await skills.body(id));
    } catch {
      // Unknown or archived skill: it cannot be patched.
    }
  }
  return out;
}

/**
 * The learning loop writes at most to the agent's team: "global" is narrowed to the team (or the agent itself), so a
 * cheap model's lesson never reaches every agent without the person.
 */
function scopeTarget(scope: ProposalDraft["scope"], agentId: string, agent: AgentDefinition | undefined): string {
  if ((scope === "team" || scope === "global") && agent?.teamId) return `team:${agent.teamId}`;
  return `private:${agentId}`;
}

export interface AcceptOptions {
  agentId: string;
  material: string;
  /** Bodies of the skills a skill-patch may change. */
  skills: Map<string, string>;
  runId?: string;
  /** The task of that run: a skill patch needs proposals from more than one task (see settle). */
  taskId?: string;
  sourceUrl?: string;
}

/** The task a proposal's evidence came from; a run without a task counts as its own. */
export const taskKeyOf = (taskId: string | undefined, runId: string | undefined): string | undefined => taskId ?? (runId ? `run:${runId}` : undefined);

/**
 * Turns validated drafts into stored proposals. Enforced here: grounding quote, skill patches only for the given
 * skills and only with edits that apply exactly, per-run cap, no repeat of a kept or recently rejected proposal, and a
 * cap on the open queue per agent. A skill patch that repeats one still waiting for a second task (settle) from another
 * task is not stored again: it adds this task as support to the waiting one, which is returned for settling.
 */
export function acceptDrafts(ctx: Ctx, drafts: ProposalDraft[], opts: AcceptOptions): LearningProposal[] {
  const { store, limits } = ctx;
  const agent = ctx.agent(opts.agentId);
  const earlier = store.proposalsForAgent(opts.agentId);
  let room = Math.max(0, limits.maxPendingPerAgent - store.openProposalCount(opts.agentId));
  const out: LearningProposal[] = [];
  for (const d of drafts) {
    if (out.length >= limits.maxProposalsPerRun || room <= 0) break;
    if (!isGrounded(d.evidence, opts.material)) continue;

    let diff: string;
    let target: string | undefined;
    const extra: ProposalExtra = { ...(opts.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}), ...(opts.taskId ? { taskId: opts.taskId } : {}) };
    if (d.kind === "skill-patch") {
      const body = d.skillId ? opts.skills.get(d.skillId) : undefined;
      if (!d.skillId || body === undefined || !d.edits?.length || applyEdits(body, d.edits) === undefined) continue;
      diff = renderEdits(d.skillId, d.edits);
      target = d.skillId;
      extra.edits = d.edits;
    } else if (d.kind === "new-skill") {
      const body = stripFrontMatter(d.diff ?? "");
      const name = skillSlug(d.skillName || d.title);
      if (body.length < 20 || !name || ctx.deps.skills?.get(name)) continue;
      diff = composeSkillMd(name, d.description?.trim() || d.title, body);
      target = name;
    } else {
      diff = (d.diff ?? "").trim();
      if (diff.length < 3) continue;
      target = scopeTarget(d.scope, opts.agentId, agent);
    }

    const key = dedupeKey(d.kind, d.title);
    const taskKey = taskKeyOf(opts.taskId, opts.runId);
    if (d.kind === "skill-patch" && taskKey) {
      const waiting = earlier.find((p) => p.kind === "skill-patch" && p.status === "proposed" && p.target === target && (dedupeKey(p.kind, p.title) === key || jaccard(p.title, d.title) >= 0.7));
      const held = waiting ? store.proposal(waiting.id) : undefined;
      if (held) {
        const support = held.extra.support ?? [];
        if (taskKeyOf(held.extra.taskId, held.proposal.runId) !== taskKey && !support.includes(taskKey) && !out.some((p) => p.id === held.proposal.id)) {
          out.push(store.updateProposal(held.proposal, { ...held.extra, support: [...support, taskKey] }));
        }
        continue;
      }
    }
    if (store.hasDuplicateProposal(opts.agentId, key)) continue;
    if ([...earlier, ...out].some((p) => p.kind === d.kind && jaccard(p.title, d.title) >= 0.7)) continue;
    const proposal: LearningProposal = {
      id: newId("lrn"),
      ...(opts.runId ? { runId: opts.runId } : {}),
      agentId: opts.agentId,
      source: opts.runId ? "run" : "forwarded",
      kind: d.kind,
      ...(target ? { target } : {}),
      title: d.title.trim(),
      diff,
      rationale: `${d.rationale.trim()}\n\nEvidence: "${clip(d.evidence.trim(), 300)}"`,
      testResult: "not-run",
      status: "proposed",
      createdAt: ctx.nowIso(),
    };
    out.push(store.putProposal(proposal, key, extra));
    room--;
  }
  return out;
}

/** Expires open proposals past their TTL and drops old rejected/rolled-back proposals and reflection records. */
export function expireOldProposals(ctx: Ctx): void {
  const nowMs = ctx.now().getTime();
  ctx.store.expireProposals(new Date(nowMs - ctx.limits.proposalTtlDays * 86_400_000).toISOString());
  ctx.store.prune(new Date(nowMs - ctx.limits.historyDays * 86_400_000).toISOString());
}

export async function reflectOnRun(ctx: Ctx, run: Run, transcript: ChatMessage[]): Promise<LearningProposal[]> {
  if (ctx.store.reflected(run.id)) return ctx.store.proposalsForRun(run.id);
  const stats = transcriptStats(transcript);
  const gate = reflectionGate(run, stats);
  if (!gate.reflect) {
    if (gate.reason !== "unfinished") ctx.store.markReflected(run.id, ctx.nowIso(), 0, gate.reason);
    return [];
  }
  expireOldProposals(ctx);
  if (ctx.store.openProposalCount(run.agentId) >= ctx.limits.maxPendingPerAgent) {
    ctx.store.markReflected(run.id, ctx.nowIso(), 0, "queue-full");
    return [];
  }

  const material = renderTranscript(transcript);
  const agent = ctx.agent(run.agentId);
  const loaded = [...new Set(run.skillsLoaded.map((s) => s.skillId))];
  const bodies = await skillBodies(ctx, loaded.slice(0, MAX_SKILLS_SHOWN));
  const res = await generateJson(ctx.deps.models, {
    role: ctx.role("reflect"),
    name: "knowledge_reflection",
    system: ctx.prompt("reflect", { maxProposals: String(ctx.limits.maxProposalsPerRun) }),
    input: {
      agent: agent ? { name: agent.name, role: agent.role, inTeam: Boolean(agent.teamId) } : { id: run.agentId },
      run: { status: run.status, outcome: run.report?.outcome ?? null, error: run.error ?? null, skillsLoaded: loaded },
      skills: [...bodies].map(([id, body]) => ({ id, body: clip(body, SKILL_BODY_CHARS) })),
      stats,
      transcript: material,
    },
    schema: ReflectOut,
    accept: ReflectAccept,
    agentId: run.agentId,
    runId: run.id,
  });
  // A concurrent reflect() of the same run may have finished while the model answered.
  if (ctx.store.reflected(run.id)) return ctx.store.proposalsForRun(run.id);
  const accepted = acceptDrafts(ctx, validDrafts(res.proposals), { runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}), agentId: run.agentId, material, skills: bodies });
  ctx.store.markReflected(run.id, ctx.nowIso(), accepted.length);
  return accepted;
}
