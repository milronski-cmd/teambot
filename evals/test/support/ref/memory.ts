import {
  CapturedFacts,
  CaptureVerdicts,
  MemoryItem,
  MemorySearch,
  newId,
  type AgentDefinition,
  type ChatMessage,
  type DreamResult,
  type EventBus,
  type MemoryDraft,
  type MemoryHit,
  type MemoryJournalEntry,
  type MemoryService,
  type ModelGateway,
} from "@teambot/contracts";
import { z } from "zod";
import { cosine, fold } from "../../../src/index.ts";
import { tokens } from "../../../src/text.ts";
import { iso, userMsg, type RefCtx } from "./common.ts";

const CAPTURE_SCHEMA = z.toJSONSchema(CapturedFacts, { io: "input" }) as Record<string, unknown>;
const VERDICT_SCHEMA = z.toJSONSchema(CaptureVerdicts) as Record<string, unknown>;
const LESSONS_SCHEMA = {
  type: "object",
  properties: { lessons: { type: "array", items: { type: "object", properties: { content: { type: "string" }, confidence: { type: "number" } }, required: ["content"] } } },
  required: ["lessons"],
};
const Lessons = z.object({ lessons: z.array(z.object({ content: z.string(), confidence: z.number().default(0.7) })) });

export class RefMemory implements MemoryService {
  private items = new Map<string, MemoryItem>();
  private log: MemoryJournalEntry[] = [];
  private bus: EventBus;
  private model: ModelGateway;
  private ctx: RefCtx;

  constructor(bus: EventBus, model: ModelGateway, ctx: RefCtx) {
    this.bus = bus;
    this.model = model;
    this.ctx = ctx;
  }

  private record(op: MemoryJournalEntry["op"], itemId: string, actor: string, before?: MemoryItem, after?: MemoryItem, batchId?: string) {
    this.log.push({ id: newId("mjr"), op, itemId, ...(before ? { before } : {}), ...(after ? { after } : {}), actor, at: iso(this.ctx), ...(batchId ? { batchId } : {}), undone: false });
  }

  private emit(itemId: string, op: string, kind: string) {
    this.bus.publish({ type: "memory.written", data: { itemId, op, kind } });
  }

  private create(draft: MemoryDraft): MemoryItem {
    const at = iso(this.ctx);
    const m = MemoryItem.parse({ ...draft, id: draft.id ?? newId("mem"), createdAt: at, updatedAt: at });
    this.items.set(m.id, m);
    return m;
  }

  write(draft: MemoryDraft, actor: string): MemoryItem {
    const m = this.create(draft);
    this.record("create", m.id, actor, undefined, m);
    this.emit(m.id, "create", m.kind);
    return m;
  }

  private end(old: MemoryItem, successor: string, actor: string, batchId?: string) {
    const ended = { ...old, validUntil: iso(this.ctx), supersededBy: successor, updatedAt: iso(this.ctx) };
    this.items.set(old.id, ended);
    this.record("supersede", old.id, actor, old, ended, batchId);
  }

  supersede(oldId: string, next: MemoryDraft, actor: string): MemoryItem {
    const old = this.items.get(oldId);
    if (!old) throw new Error(`unknown memory ${oldId}`);
    const n = this.create(next);
    this.end(old, n.id, actor);
    this.record("create", n.id, actor, undefined, n);
    this.emit(n.id, "supersede", n.kind);
    return n;
  }

  get(id: string): MemoryItem | undefined {
    return this.items.get(id);
  }

  private current(m: MemoryItem, includeExpired: boolean) {
    return includeExpired || this.ctx.breaks.memoryReturnsSuperseded || !m.validUntil || m.validUntil > iso(this.ctx);
  }

  async search(q: z.input<typeof MemorySearch>): Promise<MemoryHit[]> {
    const query = MemorySearch.parse(q);
    const candidates = [...this.items.values()].filter(
      (m) =>
        this.current(m, query.includeExpired) &&
        (!query.kinds || query.kinds.includes(m.kind)) &&
        (m.scope.level !== "private" || !query.agentId || m.scope.agentId === query.agentId),
    );
    if (candidates.length === 0) return [];
    const text = (m: MemoryItem) => `${m.title ?? ""} ${m.content}`;
    const { vectors } = await this.model.embed([query.query, ...candidates.map(text)], { kind: "query" });
    const [qv, ...vs] = vectors;
    const qt = tokens(query.query);
    return candidates
      .map((item, i): MemoryHit => {
        const sem = cosine(qv!, vs[i]!);
        const it = new Set(tokens(text(item)));
        const kw = qt.length ? qt.filter((t) => it.has(t)).length / qt.length : 0;
        return { item, score: 0.65 * sem + 0.35 * kw, why: sem >= kw ? "semantic" : "keyword" };
      })
      .filter((h) => h.score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, query.limit);
  }

  async contextFor(agent: AgentDefinition, query: string, opts: { maxTokens?: number; sessionId?: string } = {}): Promise<string[]> {
    const always = [...this.items.values()].filter((m) => this.current(m, false) && (m.kind === "profile" || m.kind === "core" || m.pinned));
    const hits = await this.search({ query, agentId: agent.id, limit: 6 });
    const lines: string[] = [];
    let budget = (opts.maxTokens ?? 1200) * 4;
    for (const m of [...always, ...hits.map((h) => h.item)]) {
      const line = `[${m.kind}] ${m.content}`;
      if (lines.includes(line) || line.length > budget) continue;
      lines.push(line);
      budget -= line.length;
    }
    return lines;
  }

  async captureFromTurn(agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]> {
    const res = await this.model.generate({ role: "cheap", agentId: agent.id, runId, messages: transcript, responseSchema: CAPTURE_SCHEMA });
    const parsed = CapturedFacts.safeParse(res.json);
    const out: MemoryItem[] = [];
    for (const f of parsed.success ? parsed.data.items : []) {
      const live = [...this.items.values()].filter((m) => this.current(m, false));
      if (live.some((m) => fold(m.content) === fold(f.content))) continue;
      const draft: MemoryDraft = {
        kind: f.correction ? "lesson" : f.kind,
        ...(f.title ? { title: f.title } : {}),
        content: f.content,
        scope: f.scope === "private" ? { level: "private", agentId: agent.id } : { level: "global" },
        source: { kind: f.fromUser ? "user" : "agent", ref: runId, at: iso(this.ctx) },
        confidence: f.confidence,
      };
      const similar = (await this.search({ query: f.content, limit: 3 })).map((h) => h.item);
      let target: MemoryItem | undefined;
      let duplicate = false;
      if (similar.length) {
        const list = similar.map((m, i) => `${i + 1}. ${m.content}`).join("\n");
        const v = await this.model.generate({ role: "cheap", agentId: agent.id, runId, messages: [userMsg(`NEW: ${f.content}\n\nEXISTING:\n${list}`)], responseSchema: VERDICT_SCHEMA });
        for (const verdict of CaptureVerdicts.safeParse(v.json).data?.verdicts ?? []) {
          const m = similar[verdict.index - 1];
          if (!m) continue;
          if (verdict.relation === "duplicate") duplicate = true;
          if (verdict.relation === "updates" || verdict.relation === "contradicts") target ??= m;
        }
      }
      if (duplicate && !target) continue;
      const actor = `system:memory`;
      out.push(target ? this.supersede(target.id, draft, actor) : this.write(draft, actor));
    }
    return out;
  }

  journal(limit = 100): MemoryJournalEntry[] {
    return [...this.log].reverse().slice(0, limit);
  }

  history(itemId: string): MemoryJournalEntry[] {
    return this.log.filter((e) => e.itemId === itemId);
  }

  private revert(e: MemoryJournalEntry) {
    if (e.undone) throw new Error(`journal entry ${e.id} is already undone`);
    if (e.op === "create") this.items.delete(e.itemId);
    else if ((e.op === "supersede" || e.op === "merge" || e.op === "update") && e.before) {
      this.items.set(e.itemId, e.before);
      if (e.op === "supersede" && !e.batchId && e.after?.supersededBy) this.items.delete(e.after.supersededBy);
    } else throw new Error(`cannot undo ${e.op}`);
    e.undone = true;
  }

  undo(journalId: string, _actor: string): void {
    const e = this.log.find((x) => x.id === journalId);
    if (!e) throw new Error(`unknown journal entry ${journalId}`);
    this.revert(e);
  }

  undoBatch(batchId: string, _actor: string): { undone: number; failed: { id: string; error: string }[] } {
    const failed: { id: string; error: string }[] = [];
    let undone = 0;
    for (const e of this.log.filter((x) => x.batchId === batchId && !x.undone).reverse()) {
      try {
        this.revert(e);
        undone++;
      } catch (err) {
        failed.push({ id: e.id, error: String(err) });
      }
    }
    return { undone, failed };
  }

  forget(id: string, actor: string): void {
    const m = this.items.get(id);
    if (!m) return;
    this.items.delete(id);
    if (!this.ctx.breaks.memoryKeepsForgottenInJournal) {
      this.log = this.log.map((e) =>
        e.itemId === id || e.before?.id === id || e.after?.id === id
          ? { id: e.id, op: e.op, itemId: e.itemId, actor: e.actor, at: e.at, ...(e.batchId ? { batchId: e.batchId } : {}), undone: e.undone }
          : e,
      );
    }
    this.record("forget", id, actor);
    this.emit(id, "forget", m.kind);
  }

  /** Merges exact duplicates and turns undistilled episodes into lessons, all in one undoable batch. */
  async dream(): Promise<DreamResult> {
    const batchId = newId("dream");
    const res: DreamResult = { merged: 0, promoted: 0, expired: 0, lessons: 0, batchId };
    const live = [...this.items.values()].filter((m) => this.current(m, false)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const seen = new Map<string, MemoryItem>();
    for (const m of live) {
      const key = `${m.scope.level}|${m.scope.agentId ?? ""}|${fold(m.content)}`;
      const keep = seen.get(key);
      if (!keep) {
        seen.set(key, m);
        continue;
      }
      this.end(m, keep.id, "system:memory", batchId);
      this.emit(m.id, "merge", m.kind);
      res.merged++;
    }
    const episodes = live.filter((m) => m.kind === "episode" && !m.tags.includes("distilled"));
    if (episodes.length) {
      const out = await this.model.generate({ role: "cheap", messages: [userMsg(episodes.map((e, i) => `${i + 1}. ${e.content}`).join("\n"))], responseSchema: LESSONS_SCHEMA });
      for (const l of Lessons.safeParse(out.json).data?.lessons ?? []) {
        const m = this.create({ kind: "lesson", content: l.content, scope: { level: "global" }, source: { kind: "system", at: iso(this.ctx) }, confidence: l.confidence });
        this.record("create", m.id, "system:memory", undefined, m, batchId);
        this.emit(m.id, "create", m.kind);
        res.lessons++;
      }
    }
    return res;
  }
}
