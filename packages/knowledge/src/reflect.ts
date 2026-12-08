import { z } from "zod";
import { newId, type ChatMessage, type LearningProposal, type Run } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { generateJson } from "./model.ts";
import { clip, jaccard, normalizeForHash, sha256 } from "./text.ts";

export const ProposalDraft = z.object({
  kind: z.enum(["memory", "lesson", "skill-patch", "new-skill"]),
  title: z.string().min(3).max(200),
  diff: z.string().min(1).max(8000),
  rationale: z.string().min(3).max(2000),
  /** A short exact quote from the source material that grounds the proposal. */
  evidence: z.string().min(1).max(600),
  skillId: z.string().optional(),
});
export type ProposalDraft = z.infer<typeof ProposalDraft>;

const ReflectOut = z.object({ proposals: z.array(ProposalDraft).max(10) });
const ReflectAccept = z.object({ proposals: z.array(z.unknown()).prefault([]) });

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

const UNFINISHED = new Set<Run["status"]>(["running", "waiting-approval", "paused"]);

/**
 * Code-level gate before any model call. A successful run with one request, no tool errors and little work has
 * nothing to teach; reflecting on it would only invent lessons.
 */
export function reflectionGate(run: Run, s: TranscriptStats): { reflect: true } | { reflect: false; reason: string } {
  if (UNFINISHED.has(run.status)) return { reflect: false, reason: "unfinished" };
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

/**
 * Turns validated drafts into stored proposals. Enforced here: grounding quote, skill patches only for skills the run
 * actually loaded, per-run cap, duplicates against open proposals, and a cap on the open queue per agent.
 */
export function acceptDrafts(
  ctx: Ctx,
  drafts: ProposalDraft[],
  opts: { runId: string; agentId: string; material: string; loadedSkills?: string[] },
): LearningProposal[] {
  const { store, limits } = ctx;
  const open = store.proposals("proposed").filter((p) => p.agentId === opts.agentId);
  let room = Math.max(0, limits.maxPendingPerAgent - store.openProposalCount(opts.agentId));
  const out: LearningProposal[] = [];
  for (const d of drafts) {
    if (out.length >= limits.maxProposalsPerRun || room <= 0) break;
    if (!isGrounded(d.evidence, opts.material)) continue;
    if (d.kind === "skill-patch" && (!d.skillId || !(opts.loadedSkills ?? []).includes(d.skillId))) continue;
    const key = dedupeKey(d.kind, d.title);
    if (store.hasDuplicateProposal(opts.agentId, key)) continue;
    if ([...open, ...out].some((p) => p.kind === d.kind && jaccard(p.title, d.title) >= 0.7)) continue;
    const diff = d.kind === "skill-patch" && d.skillId && !d.diff.startsWith("---") ? `--- skill:${d.skillId}\n+++ skill:${d.skillId}\n${d.diff}` : d.diff;
    const proposal: LearningProposal = {
      id: newId("lrn"),
      runId: opts.runId,
      agentId: opts.agentId,
      kind: d.kind,
      title: d.title.trim(),
      diff,
      rationale: `${d.rationale.trim()}\n\nEvidence: "${clip(d.evidence.trim(), 300)}"`,
      testResult: "not-run",
      status: "proposed",
      createdAt: ctx.now().toISOString(),
    };
    out.push(store.putProposal(proposal, key));
    room--;
  }
  return out;
}

export function expireOldProposals(ctx: Ctx): void {
  ctx.store.expireProposals(new Date(ctx.now().getTime() - ctx.limits.proposalTtlDays * 86_400_000).toISOString());
}

export async function reflectOnRun(ctx: Ctx, run: Run, transcript: ChatMessage[]): Promise<LearningProposal[]> {
  if (ctx.store.reflected(run.id)) return ctx.store.proposalsForRun(run.id);
  const stats = transcriptStats(transcript);
  const gate = reflectionGate(run, stats);
  if (!gate.reflect) {
    if (gate.reason !== "unfinished") ctx.store.markReflected(run.id, ctx.now().toISOString(), 0, gate.reason);
    return [];
  }
  expireOldProposals(ctx);
  if (ctx.store.openProposalCount(run.agentId) >= ctx.limits.maxPendingPerAgent) {
    ctx.store.markReflected(run.id, ctx.now().toISOString(), 0, "queue-full");
    return [];
  }

  const material = renderTranscript(transcript);
  const agent = ctx.agent(run.agentId);
  const loadedSkills = run.skillsLoaded.map((s) => s.skillId);
  const res = await generateJson(ctx.deps.models, {
    role: ctx.role("reflect"),
    name: "knowledge_reflection",
    system: ctx.prompt("reflect", { maxProposals: String(ctx.limits.maxProposalsPerRun) }),
    input: {
      agent: agent ? { name: agent.name, role: agent.role } : { id: run.agentId },
      run: { status: run.status, error: run.error ?? null, skillsLoaded: loadedSkills },
      stats,
      transcript: material,
    },
    schema: ReflectOut,
    accept: ReflectAccept,
    agentId: run.agentId,
    runId: run.id,
  });
  const accepted = acceptDrafts(ctx, validDrafts(res.proposals), { runId: run.id, agentId: run.agentId, material, loadedSkills });
  ctx.store.markReflected(run.id, ctx.now().toISOString(), accepted.length);
  return accepted;
}
