import {
  actor,
  isPersonActor,
  CapturedFact,
  CapturedFacts,
  CaptureVerdicts,
  type AgentDefinition,
  type ChatMessage,
  type MemoryDraft,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
} from "@teambot/contracts";
import { z } from "zod";
import { isCoreKind, type MemoryCore } from "./core.ts";
import { MemoryError } from "./errors.ts";
import type { Filter, StoredItem } from "./repo.ts";
import { nearest } from "./search.ts";
import { contentHash, ftsQuery, jaccard, keywords, numberSignature, stemOverlap } from "./text.ts";
import { scanThreats } from "./threats.ts";

/** JSON Schema for a model's structured output, without the meta-schema key some providers refuse. */
export function responseSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _meta, ...rest } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  return rest;
}

const CAPTURE_SCHEMA = responseSchema(CapturedFacts);
const VERDICT_SCHEMA = responseSchema(CaptureVerdicts);
const Verdict = CaptureVerdicts.shape.verdicts.element;
export type Relation = z.infer<typeof Verdict>["relation"];

const MAX_CANDIDATES = 8;
const MAX_CONTENT = 1000;
const MAX_TITLE = 120;
const MAX_ENTITIES = 8;
/** Episodes this close in time and in the same scope may be one event told twice (a second run of the same task). */
const SAME_EVENT_MS = 2 * 86_400_000;

/** A candidate as the model returned it (contract CapturedFact), cut to the sizes memory stores. */
function bounded(c: CapturedFact): CapturedFact | undefined {
  const content = c.content.trim();
  if (content.length < 3 || content.length > MAX_CONTENT) return undefined;
  const entities = c.entities
    .map((e) => ({ ...e, name: e.name.trim().slice(0, MAX_TITLE) }))
    .filter((e) => e.name)
    .slice(0, MAX_ENTITIES);
  const title = c.title?.trim().slice(0, MAX_TITLE);
  const out: CapturedFact = { ...c, content, entities };
  if (title) out.title = title;
  else delete out.title;
  return out;
}

/** Start of a user message that corrects the agent (Dutch and English). Used only when no model is available. */
const CORRECTION =
  /^(?:no[,.!]|nope\b|wrong\b|that'?s (?:not|wrong)|not like that|don'?t do|do not do|stop doing|i (?:already )?said|i told you|nee[,.!]|niet zo\b|fout\b|dat klopt niet|dat is niet (?:goed|juist)|zo doen we dat niet|stop met|ik zei|dat heb ik (?:al )?gezegd|ik had (?:al )?gezegd)/i;

export function isCorrection(text: string): boolean {
  return CORRECTION.test(text.trim());
}

export function messageText(m: ChatMessage): string {
  return m.parts
    .map((p) => {
      if (p.type === "text") return p.text;
      if (p.type === "tool-call") return `[tool call ${p.toolId}]`;
      if (p.type === "tool-result") {
        const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? null);
        return `[tool result ${p.toolId}] ${out.slice(0, 500)}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** A "user" message the person wrote (ChatMessage.author missing or a person actor), not a brief or a TeamBot note. */
export const fromPerson = (m: ChatMessage): boolean => m.role === "user" && (m.author === undefined || isPersonActor(m.author));

/** Label of a message in the capture transcript; prompts/memory/capture.md explains them. */
function speaker(m: ChatMessage): string {
  if (m.role !== "user") return m.role.toUpperCase();
  if (fromPerson(m)) return "USER";
  return m.author?.startsWith("agent:") ? "TASK BRIEF (from another agent)" : "TEAMBOT (automatic)";
}

function renderTranscript(transcript: ChatMessage[], maxChars: number): string {
  const lines = transcript.filter((m) => m.role !== "system").map((m) => `${speaker(m)}: ${messageText(m)}`);
  let text = lines.join("\n\n");
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
}

const toolKey = (s: string): string => s.toLowerCase().replace(/[_\-:.]+/g, " ").trim();

/**
 * Tools whose behaviour this turn cannot vouch for: a call failed or was refused, or the tool was called only once.
 * One call (often with a wrong argument) proves nothing about what a tool can do.
 */
export function unreliableTools(transcript: ChatMessage[]): string[] {
  const calls = new Map<string, number>();
  const failed = new Set<string>();
  for (const m of transcript) {
    for (const p of m.parts) {
      if (p.type === "tool-call") calls.set(p.toolId, (calls.get(p.toolId) ?? 0) + 1);
      else if (p.type === "tool-result" && p.isError) failed.add(p.toolId);
    }
  }
  return [...calls].filter(([id, n]) => n === 1 || failed.has(id)).map(([id]) => id);
}

/** An agent's claim about one of those tools ("site_read only returns metadata"); the person's own word stays. */
function claimsAboutTools(c: CapturedFact, tools: string[]): boolean {
  if (c.fromUser || tools.length === 0) return false;
  const text = ` ${toolKey(`${c.title ?? ""} ${c.content}`)} `;
  return tools.some((id) => {
    const key = toolKey(id.split(":").pop() ?? id);
    return key.length > 2 && text.includes(` ${key} `);
  });
}

export function parseJson(res: { text: string; json?: unknown }): unknown {
  if (res.json !== undefined) return res.json;
  const m = /\{[\s\S]*\}/.exec(res.text);
  if (!m) return undefined;
  try {
    return JSON.parse(m[0]);
  } catch {
    return undefined;
  }
}

/**
 * After a turn: the cheap/local model proposes candidate memories (CapturedFacts; it may propose nothing), each is
 * checked against what is already known (forgotten, duplicate by hash/embedding/keywords, contradiction by model,
 * CaptureVerdicts) and stored with source and confidence. User corrections become lessons. Facts about the user are
 * stored as facts tagged "about-user"; dream() promotes stable ones into USER.md so the bounded profile is never
 * written directly from a single turn. The checks and writes of all captures run one at a time, and every stored
 * candidate gets its vector before the next one is checked, so two paraphrases are not both stored.
 */
export async function captureFromTurn(core: MemoryCore, agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]> {
  const userTexts = transcript.filter((m) => m.role === "user").map(messageText).map((t) => t.trim()).filter(Boolean);
  if (userTexts.join(" ").length < 8) return [];
  const personTexts = transcript.filter(fromPerson).map(messageText).map((t) => t.trim()).filter(Boolean);
  const lastUser = personTexts[personTexts.length - 1] ?? "";

  let candidates: CapturedFact[] | undefined;
  if (core.models) {
    try {
      const res = await core.models.generate({
        role: "cheap",
        system: core.prompts.render("capture", { agent_name: agent.name, agent_role: agent.role, today: core.iso().slice(0, 10) }),
        messages: [{ role: "user", parts: [{ type: "text", text: renderTranscript(transcript, 12_000) }] }],
        responseSchema: CAPTURE_SCHEMA,
        temperature: 0,
        maxOutputTokens: 1500,
        agentId: agent.id,
        runId,
      });
      const raw = parseJson(res) as { items?: unknown } | undefined;
      const list = Array.isArray(raw?.items) ? raw.items : [];
      candidates = list.flatMap((c) => {
        const r = CapturedFact.safeParse(c);
        const b = r.success ? bounded(r.data) : undefined;
        return b ? [b] : [];
      });
      if (candidates.length < list.length) core.log("info", "capture: dropped candidates that do not match the CapturedFact schema", { dropped: list.length - candidates.length });
    } catch (err) {
      core.log("warn", "capture model call failed; only direct user corrections are kept", { error: String(err) });
    }
  }
  if (candidates === undefined) {
    candidates = isCorrection(lastUser)
      ? [CapturedFact.parse({ kind: "lesson", content: lastUser.slice(0, MAX_CONTENT), confidence: 0.8, fromUser: true, correction: true })]
      : [];
  }
  candidates = checkedAuthorship(candidates, personTexts.length > 0, unreliableTools(transcript), core);
  if (candidates.length === 0) return [];

  const list = candidates.slice(0, MAX_CANDIDATES);
  return core.exclusive(async () => {
    const stored: MemoryItem[] = [];
    for (const c of list) {
      try {
        const item = await storeCandidate(core, agent, c, runId);
        if (!item) continue;
        stored.push(item);
        await core.embedNow(item.id);
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        core.log("info", "captured candidate rejected", { code: err.code, content: c.content.slice(0, 80) });
      }
    }
    return stored;
  });
}

/**
 * What the model may not decide on its own. Without a message from the person (a task turn whose input is another
 * agent's brief) nothing is "from the user": no profile facts, no corrections. Claims about tools this turn cannot
 * vouch for are dropped.
 */
function checkedAuthorship(candidates: CapturedFact[], personSpoke: boolean, tools: string[], core: MemoryCore): CapturedFact[] {
  const out = candidates.flatMap((c) => {
    if (personSpoke) return [c];
    if (c.kind === "profile") return [];
    return [{ ...c, fromUser: false, correction: false }];
  });
  const kept = out.filter((c) => !claimsAboutTools(c, tools));
  if (kept.length < candidates.length) core.log("info", "capture: dropped candidates the turn cannot vouch for", { dropped: candidates.length - kept.length });
  return kept;
}

/** Draft without entities: those are created only when the candidate is actually stored. */
function draftFor(core: MemoryCore, agent: AgentDefinition, c: CapturedFact, runId: string): MemoryDraft {
  const at = core.iso();
  let kind: MemoryKind = c.correction ? "lesson" : c.kind;
  const tags = ["captured"];
  let scope: MemoryScope = { level: "private", agentId: agent.id };
  if (kind === "profile") {
    kind = "fact";
    tags.push("about-user");
    scope = { level: "global" };
  } else if (c.scope === "team" && agent.teamId) scope = { level: "team", teamId: agent.teamId };
  else if (c.scope === "global") scope = { level: "global" };
  if (c.correction) tags.push("correction");
  const until = c.validUntil ? Date.parse(c.validUntil) : Number.NaN;
  const draft: MemoryDraft = {
    kind,
    scope,
    content: c.content,
    source: { kind: c.fromUser || c.correction ? "user" : "agent", ref: `run:${runId}`, title: agent.name, at },
    confidence: c.correction ? Math.max(c.confidence, 0.85) : c.confidence,
    tags,
    validFrom: at,
  };
  if (c.title) draft.title = c.title;
  else if (kind === "entity" && c.entities[0]) draft.title = c.entities[0].name;
  if (Number.isFinite(until) && until > core.clock().getTime()) draft.validUntil = new Date(until).toISOString();
  return draft;
}

/** Entities the candidate names, created (implicitly) right before it is written. */
function withEntities(core: MemoryCore, draft: MemoryDraft, c: CapturedFact): MemoryDraft {
  const entityIds = c.entities.map((e) => core.upsertEntity({ name: e.name, type: e.type }, { auto: true }).id);
  return entityIds.length > 0 ? { ...draft, entityIds } : draft;
}

export interface Neighbour {
  stored: StoredItem;
  sim: number;
  /** sim is an embedding cosine (else keyword overlap, which needs other thresholds). */
  semantic: boolean;
}

/** Existing items most similar to text: by embedding when available, else by keyword overlap. */
export async function neighbours(core: MemoryCore, text: string, filter: Filter, k: number): Promise<Neighbour[]> {
  const vec = await core.embedQuery(text, "passage");
  if (vec) {
    const rows = nearest(core, vec, filter, k);
    const items = core.repo.byRids(rows.map((r) => r.rid));
    return rows.flatMap((r) => {
      const stored = items.get(r.rid);
      return stored ? [{ stored, sim: r.sim, semantic: true }] : [];
    });
  }
  const match = ftsQuery(text);
  if (!match) return [];
  const rows = core.repo.keyword(match, filter, k * 2);
  const items = core.repo.byRids(rows.map((r) => r.rid));
  const words = keywords(text);
  return rows
    .flatMap((r) => {
      const stored = items.get(r.rid);
      return stored ? [{ stored, sim: jaccard(words, keywords(stored.item.content)), semantic: false }] : [];
    })
    .sort((a, b) => b.sim - a.sim)
    .slice(0, k);
}

export async function relations(core: MemoryCore, content: string, existing: MemoryItem[], agentId?: string, runId?: string): Promise<Relation[]> {
  if (!core.models || existing.length === 0) return existing.map(() => "unrelated");
  try {
    const list = existing.map((m, i) => `${i + 1}. ${m.content}`).join("\n");
    const res = await core.models.generate({
      role: "cheap",
      system: core.prompts.render("contradiction"),
      messages: [{ role: "user", parts: [{ type: "text", text: `NEW: ${content}\n\nEXISTING:\n${list}` }] }],
      responseSchema: VERDICT_SCHEMA,
      temperature: 0,
      maxOutputTokens: 400,
      ...(agentId ? { agentId } : {}),
      ...(runId ? { runId } : {}),
    });
    const raw = parseJson(res) as { verdicts?: unknown } | undefined;
    const out: Relation[] = existing.map(() => "unrelated");
    for (const v of Array.isArray(raw?.verdicts) ? raw.verdicts : []) {
      const r = Verdict.safeParse(v);
      if (r.success && r.data.index >= 1 && r.data.index <= out.length) out[r.data.index - 1] = r.data.relation;
    }
    return out;
  } catch (err) {
    core.log("warn", "contradiction check failed; storing without it", { error: String(err) });
    return existing.map(() => "unrelated");
  }
}

/** A guess by an agent never overrides what the user said; otherwise newer wins unless much less certain. */
export function mayOverride(next: { confidence: number; fromUser: boolean }, old: MemoryItem): boolean {
  if (next.fromUser) return true;
  if (old.source.kind === "user") return false;
  return next.confidence >= old.confidence - 0.15;
}

async function storeCandidate(core: MemoryCore, agent: AgentDefinition, c: CapturedFact, runId: string): Promise<MemoryItem | undefined> {
  if (core.repo.isForgotten(contentHash(c.content))) return undefined;
  if (scanThreats(c.content, "strict").length > 0) return undefined;
  const res = await storeChecked(core, draftFor(core, agent, c, runId), {
    filter: { now: core.iso(), visibleTo: { agentId: agent.id, teamId: agent.teamId } },
    agentId: agent.id,
    runId,
    fromUser: c.fromUser || c.correction,
    actor: actor.system("memory"),
    prepare: (d) => withEntities(core, d, c),
  });
  return res.stored ? res.item : undefined;
}

/** The item that holds a fact: written (or superseding an older one) now, or an existing one that already says it. */
export type CheckedWrite = { item: MemoryItem; stored: boolean };

const sameScope = (a: MemoryScope, b: MemoryDraft["scope"]): boolean =>
  a.level === b.level && (a.level !== "private" || a.agentId === (b as { agentId?: string }).agentId) && (a.level !== "team" || a.teamId === (b as { teamId?: string }).teamId);

/**
 * Writes `draft` unless the same fact is already stored among the items `filter` selects: the same text, a
 * near-identical neighbour, or what the relation model calls a duplicate. An update (or a contradiction) supersedes the
 * old item. Episodes are events: only a recent episode in the same scope can be the same one (told again by a second
 * run of the task), and a "contradiction" between two events is just another event.
 */
export async function storeChecked(
  core: MemoryCore,
  draft: MemoryDraft,
  o: { filter: Filter; agentId?: string; runId?: string; fromUser: boolean; actor: string; prepare?: (d: MemoryDraft) => MemoryDraft },
): Promise<CheckedWrite> {
  const prepare = o.prepare ?? ((d: MemoryDraft) => d);
  const same = core.repo.findByHash(contentHash(draft.content), o.filter)[0];
  if (same) return { item: same.item, stored: false };

  const near = await neighbours(core, draft.content, o.filter, 5);
  const vectors = near[0]?.semantic === true;
  const dupAt = vectors ? core.limits.duplicateSimilarity : 0.8;
  const relAt = vectors ? core.limits.relatedSimilarity : 0.3;
  const sig = numberSignature(draft.content);
  const twin = near.find((n) => n.sim >= dupAt && numberSignature(n.stored.item.content) === sig);
  if (twin) return { item: twin.stored.item, stored: false };

  // Paraphrases ("verzin geen bedragen" / "geen bedragen verzinnen") share word forms even when vectors or exact
  // keywords miss them; the model then decides whether they say the same thing.
  const words = keywords(draft.content);
  const close = (n: Neighbour) => n.sim >= relAt || stemOverlap(words, keywords(n.stored.item.content)) >= 0.6;
  const episode = draft.kind === "episode";
  const since = core.clock().getTime() - SAME_EVENT_MS;
  const candidate = (n: Neighbour) =>
    episode ? n.stored.item.kind === "episode" && sameScope(n.stored.item.scope, draft.scope) && Date.parse(n.stored.item.createdAt) >= since : n.stored.item.kind !== "episode";
  const related = near.filter((n) => candidate(n) && close(n)).slice(0, 3);
  if (related.length > 0 && core.models) {
    const rel = await relations(core, draft.content, related.map((n) => n.stored.item), o.agentId, o.runId);
    const dup = rel.indexOf("duplicate");
    if (dup >= 0) return { item: related[dup]!.stored.item, stored: false };
    const idx = rel.findIndex((r) => r === "updates" || (!episode && r === "contradicts"));
    const target = idx >= 0 ? related[idx]!.stored.item : undefined;
    if (target) {
      if (!mayOverride({ confidence: draft.confidence ?? 0.7, fromUser: o.fromUser }, target)) return { item: target, stored: false };
      // The new version takes the old one's place: a shared fact corrected in one agent's chat stays shared.
      const next: MemoryDraft = isCoreKind(target.kind) ? { ...draft, kind: target.kind, scope: target.scope } : { ...draft, scope: target.scope };
      try {
        return { item: core.supersede(target.id, prepare(next), o.actor), stored: true };
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        return { item: core.write(prepare({ ...draft, tags: [...(draft.tags ?? []), `contradicts:${target.id}`] }), o.actor), stored: true };
      }
    }
  }
  return { item: core.write(prepare(draft), o.actor), stored: true };
}
