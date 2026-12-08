import { Entity, type AgentDefinition, type ChatMessage, type MemoryItem, type MemoryKind, type MemoryScope } from "@teambot/contracts";
import { z } from "zod";
import { isCoreKind, type ItemDraft, type MemoryCore } from "./core.ts";
import { MemoryError } from "./errors.ts";
import type { Filter, StoredItem } from "./repo.ts";
import { nearest } from "./search.ts";
import { contentHash, ftsQuery, jaccard, keywords, numberSignature } from "./text.ts";
import { scanThreats } from "./threats.ts";

const Candidate = z.object({
  kind: z.enum(["fact", "profile", "lesson", "episode", "entity"]).catch("fact"),
  content: z.string().trim().min(3).max(1000),
  title: z.string().max(120).optional().catch(undefined),
  confidence: z.number().min(0).max(1).catch(0.6),
  scope: z.enum(["private", "team", "global"]).catch("private"),
  fromUser: z.boolean().catch(false),
  correction: z.boolean().catch(false),
  entities: z.array(z.object({ name: z.string().trim().min(1).max(120), type: Entity.shape.type.catch("other") })).max(8).catch([]),
  validUntil: z.string().optional().catch(undefined),
});
type Candidate = z.infer<typeof Candidate>;

const CAPTURE_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "profile", "lesson", "episode", "entity"] },
          content: { type: "string" },
          title: { type: "string" },
          confidence: { type: "number" },
          scope: { type: "string", enum: ["private", "team", "global"] },
          fromUser: { type: "boolean" },
          correction: { type: "boolean" },
          entities: { type: "array", items: { type: "object", properties: { name: { type: "string" }, type: { type: "string" } }, required: ["name"] } },
          validUntil: { type: "string" },
        },
        required: ["kind", "content"],
      },
    },
  },
  required: ["items"],
} as const;

const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        properties: { index: { type: "integer" }, relation: { type: "string", enum: ["duplicate", "updates", "contradicts", "unrelated"] } },
        required: ["index", "relation"],
      },
    },
  },
  required: ["verdicts"],
} as const;

const Verdicts = z.object({
  verdicts: z.array(z.object({ index: z.number().int(), relation: z.enum(["duplicate", "updates", "contradicts", "unrelated"]).catch("unrelated") })).catch([]),
});
export type Relation = z.infer<typeof Verdicts>["verdicts"][number]["relation"];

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

function renderTranscript(transcript: ChatMessage[], maxChars: number): string {
  const lines = transcript.filter((m) => m.role !== "system").map((m) => `${m.role.toUpperCase()}: ${messageText(m)}`);
  let text = lines.join("\n\n");
  if (text.length > maxChars) text = text.slice(text.length - maxChars);
  return text;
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
 * After a turn: the cheap/local model proposes candidate memories (it may propose nothing), each is checked
 * against what is already known (forgotten, duplicate by hash/embedding/keywords, contradiction by model) and
 * stored with source and confidence. User corrections become lessons. Facts about the user are stored as
 * facts tagged "about-user"; dream() promotes stable ones into USER.md so the bounded profile is never
 * written directly from a single turn.
 */
export async function captureFromTurn(core: MemoryCore, agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]> {
  const userTexts = transcript.filter((m) => m.role === "user").map(messageText).map((t) => t.trim()).filter(Boolean);
  if (userTexts.join(" ").length < 8) return [];
  const lastUser = userTexts[userTexts.length - 1] ?? "";

  let candidates: Candidate[] | undefined;
  if (core.models) {
    try {
      const res = await core.models.generate({
        role: "cheap",
        system: core.prompts.render("capture", { agent_name: agent.name, agent_role: agent.role, today: core.iso().slice(0, 10) }),
        messages: [{ role: "user", parts: [{ type: "text", text: renderTranscript(transcript, 12_000) }] }],
        responseSchema: CAPTURE_SCHEMA as unknown as Record<string, unknown>,
        temperature: 0,
        maxOutputTokens: 1500,
        agentId: agent.id,
        runId,
      });
      const raw = parseJson(res) as { items?: unknown } | undefined;
      const list = Array.isArray(raw?.items) ? raw.items : [];
      candidates = list.flatMap((c) => {
        const r = Candidate.safeParse(c);
        return r.success ? [r.data] : [];
      });
    } catch (err) {
      core.log("warn", "capture model call failed; only direct user corrections are kept", { error: String(err) });
    }
  }
  if (candidates === undefined) {
    candidates = isCorrection(lastUser)
      ? [Candidate.parse({ kind: "lesson", content: lastUser.slice(0, 1000), confidence: 0.8, fromUser: true, correction: true })]
      : [];
  }

  const stored: MemoryItem[] = [];
  for (const c of candidates.slice(0, 8)) {
    try {
      const item = await storeCandidate(core, agent, c, runId);
      if (item) stored.push(item);
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      core.log("info", "captured candidate rejected", { code: err.code, content: c.content.slice(0, 80) });
    }
  }
  return stored;
}

function draftFor(core: MemoryCore, agent: AgentDefinition, c: Candidate, runId: string): ItemDraft {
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
  const entityIds = c.entities.map((e) => core.upsertEntity({ name: e.name, type: e.type }).id);
  const until = c.validUntil ? Date.parse(c.validUntil) : Number.NaN;
  const draft: ItemDraft = {
    kind,
    scope,
    content: c.content,
    source: { kind: c.fromUser || c.correction ? "user" : "agent", ref: `run:${runId}`, title: agent.name, at },
    confidence: c.correction ? Math.max(c.confidence, 0.85) : c.confidence,
    entityIds,
    tags,
    validFrom: at,
  };
  if (c.title) draft.title = c.title;
  else if (kind === "entity" && c.entities[0]) draft.title = c.entities[0].name;
  if (Number.isFinite(until) && until > core.clock().getTime()) draft.validUntil = new Date(until).toISOString();
  return draft;
}

export interface Neighbour {
  stored: StoredItem;
  sim: number;
}

/** Existing items most similar to text: by embedding when available, else by keyword overlap. */
export async function neighbours(core: MemoryCore, text: string, filter: Filter, k: number): Promise<Neighbour[]> {
  const vec = await core.embedQuery(text);
  if (vec) {
    const rows = await nearest(core, vec, filter, k);
    const items = core.repo.byRids(rows.map((r) => r.rid));
    return rows.flatMap((r) => {
      const stored = items.get(r.rid);
      return stored ? [{ stored, sim: r.sim }] : [];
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
      return stored ? [{ stored, sim: jaccard(words, keywords(stored.item.content)) }] : [];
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
      responseSchema: VERDICT_SCHEMA as unknown as Record<string, unknown>,
      temperature: 0,
      maxOutputTokens: 400,
      ...(agentId ? { agentId } : {}),
      ...(runId ? { runId } : {}),
    });
    const parsed = Verdicts.safeParse(parseJson(res));
    const out: Relation[] = existing.map(() => "unrelated");
    if (parsed.success) for (const v of parsed.data.verdicts) if (v.index >= 1 && v.index <= out.length) out[v.index - 1] = v.relation;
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

async function storeCandidate(core: MemoryCore, agent: AgentDefinition, c: Candidate, runId: string): Promise<MemoryItem | undefined> {
  if (core.repo.isForgotten(contentHash(c.content))) return undefined;
  if (scanThreats(c.content, "strict").length > 0) return undefined;
  const draft = draftFor(core, agent, c, runId);
  const actor = `capture:${agent.id}`;
  const filter: Filter = { now: core.iso(), visibleTo: { agentId: agent.id, teamId: agent.teamId } };
  if (core.repo.findByHash(contentHash(c.content), filter).length > 0) return undefined;

  const near = await neighbours(core, c.content, filter, 5);
  const vectors = core.models !== undefined && near.length > 0;
  const dupAt = vectors ? core.limits.duplicateSimilarity : 0.8;
  const relAt = vectors ? core.limits.relatedSimilarity : 0.3;
  const sig = numberSignature(c.content);
  if (near.some((n) => n.sim >= dupAt && numberSignature(n.stored.item.content) === sig)) return undefined;

  const related = draft.kind === "episode" ? [] : near.filter((n) => n.sim >= relAt && n.stored.item.kind !== "episode").slice(0, 3);
  if (related.length > 0 && core.models) {
    const rel = await relations(core, c.content, related.map((n) => n.stored.item), agent.id, runId);
    if (rel.includes("duplicate")) return undefined;
    const idx = rel.findIndex((r) => r === "updates" || r === "contradicts");
    const target = idx >= 0 ? related[idx]!.stored.item : undefined;
    if (target) {
      if (!mayOverride({ confidence: draft.confidence ?? 0.7, fromUser: c.fromUser || c.correction }, target)) return undefined;
      // The new version takes the old one's place: a shared fact corrected in one agent's chat stays shared.
      const next: ItemDraft = isCoreKind(target.kind) ? { ...draft, kind: target.kind, scope: target.scope } : { ...draft, scope: target.scope };
      try {
        return core.supersede(target.id, next, actor);
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        return core.write({ ...draft, tags: [...(draft.tags ?? []), `contradicts:${target.id}`] }, actor);
      }
    }
  }
  return core.write(draft, actor);
}
