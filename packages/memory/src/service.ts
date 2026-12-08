import type { AgentDefinition, ChatMessage, Entity, MemoryHit, MemoryItem, MemoryJournalEntry, MemoryKind, MemorySearch, MemoryService } from "@teambot/contracts";
import type { z } from "zod";
import { captureFromTurn } from "./capture.ts";
import { MemoryCore, type CoreOp, type CoreTarget, type EntityInput, type ItemDraft, type MemoryDeps, type MemoryLimits } from "./core.ts";
import { dream, type DreamResult } from "./dream.ts";
import { MemoryError } from "./errors.ts";
import { charCount, fileFor } from "./markdown.ts";
import { hybridSearch, type SearchOptions } from "./search.ts";
import { estimateTokens } from "./text.ts";

const RECALL_KINDS: MemoryKind[] = ["fact", "entity", "episode", "lesson", "knowledge"];

/** MemoryService plus the operations the dashboard, the memory tools and maintenance need. */
// CONTRACT-PROPOSAL: move editCore, coreEntries, undoBatch, history, entities/upsertEntity into MemoryService, and give
// contextFor an optional sessionId so the snapshot can be frozen per session instead of per agent + idle timeout.
export interface TeamBotMemory extends MemoryService {
  write(item: ItemDraft, actor: string): MemoryItem;
  supersede(oldId: string, next: ItemDraft, actor: string): MemoryItem;
  search(q: z.input<typeof MemorySearch>, opts?: SearchOptions): Promise<MemoryHit[]>;
  dream(): Promise<DreamResult>;
  /** Hermes-style batch edit of profile (USER.md) or a core MEMORY.md; all-or-nothing against the char limit. */
  editCore(target: CoreTarget, ops: CoreOp[], actor: string): { usage: string; entryCount: number; changed: number };
  /** Current entries of a bounded file, with usage. */
  coreEntries(target: CoreTarget): { entries: MemoryItem[]; usage: string; chars: number; limit: number };
  /** Undo every change of one batch (e.g. one dream() run), newest first. */
  undoBatch(batchId: string, actor: string): { undone: number; failed: { id: string; error: string }[] };
  entities(): Entity[];
  upsertEntity(e: EntityInput): Entity;
  /** History of one item ("why do I know this?"). */
  history(itemId: string): MemoryJournalEntry[];
  /** Pull hand edits of the Markdown files into SQLite. Returns the number of changes. */
  syncFiles(): number;
  /** Drop the frozen snapshot so the next contextFor() shows the latest profile/core memory. */
  refreshSnapshot(agentId?: string): void;
  /** Wait for pending embeddings. */
  flush(): Promise<void>;
  readonly vectorBackend: "sqlite-vec" | "js";
  readonly limits: MemoryLimits;
}

export function createMemoryService(deps: MemoryDeps): TeamBotMemory {
  const core = new MemoryCore(deps);
  core.syncAll();
  const snapshots = new Map<string, { text: string | undefined; servedAt: number }>();

  const recallLine = (h: MemoryHit): string => {
    const it = h.item;
    const raw = (it.title && !it.content.startsWith(it.title) ? `${it.title}: ` : "") + it.content.replace(/\s+/g, " ").trim();
    const text = raw.length > 500 ? `${raw.slice(0, 497)}...` : raw;
    const src = [it.source.kind, it.source.title, it.source.at.slice(0, 10)].filter(Boolean).join(", ");
    return `- [${it.kind}] ${text} (id ${it.id}; source: ${src}; confidence ${it.confidence.toFixed(1)})`;
  };

  const coreEntries = (target: CoreTarget) => {
    const kind = target.kind;
    const file = fileFor(kind, target.kind === "profile" ? { level: "global" } : target.scope);
    core.syncFile(file);
    const entries = core.repo.listFile(file).map((s) => s.item);
    const chars = charCount(entries.map((e) => e.content));
    const limit = core.limitFor(kind);
    return { entries, chars, limit, usage: `${Math.min(100, Math.floor((chars / limit) * 100))}% — ${chars}/${limit} chars` };
  };

  const renderSnapshot = (agent: AgentDefinition, maxTokens: number): string | undefined => {
    const sections: [string, CoreTarget | undefined][] = [
      ["profile", { kind: "profile" }],
      ["agent", { kind: "core", scope: { level: "private", agentId: agent.id } }],
      ["team", agent.teamId ? { kind: "core", scope: { level: "team", teamId: agent.teamId } } : undefined],
      ["global", { kind: "core", scope: { level: "global" } }],
    ];
    const vars: Record<string, string> = {};
    let any = false;
    const entriesOf = (target: CoreTarget) => {
      try {
        return coreEntries(target);
      } catch (err) {
        if (!(err instanceof MemoryError)) throw err;
        return undefined;
      }
    };
    for (const [name, target] of sections) {
      const c = target ? entriesOf(target) : undefined;
      vars[name] = c ? c.entries.map((e) => e.content).join("\n§\n") : "";
      vars[`${name}_usage`] = c?.usage ?? "";
      if (vars[name]) any = true;
    }
    if (!any) return undefined;
    let text = dropEmptySections(core.prompts.render("snapshot", vars));
    for (const name of ["global", "team", "agent", "profile"]) {
      if (estimateTokens(text) <= maxTokens) return text;
      vars[name] = "";
      if (sections.every(([n]) => !vars[n])) return undefined;
      text = dropEmptySections(core.prompts.render("snapshot", vars));
    }
    return undefined;
  };

  /** Frozen per agent while turns keep coming (prompt-cache stable); refreshed after an idle gap. */
  const snapshotFor = (agent: AgentDefinition, maxTokens: number): string | undefined => {
    const fresh = renderSnapshot(agent, Number.MAX_SAFE_INTEGER);
    const nowMs = core.clock().getTime();
    const cached = snapshots.get(agent.id);
    const text = cached && cached.text !== fresh && nowMs - cached.servedAt < core.limits.snapshotIdleMs ? cached.text : fresh;
    snapshots.set(agent.id, { text, servedAt: nowMs });
    if (!text || estimateTokens(text) <= maxTokens) return text;
    return renderSnapshot(agent, maxTokens);
  };

  const service: TeamBotMemory = {
    get vectorBackend() {
      return core.vectorBackend;
    },
    get limits() {
      return core.limits;
    },
    write: (item, actor) => core.write(item, actor),
    supersede: (oldId, next, actor) => core.supersede(oldId, next, actor),
    get: (id) => core.repo.byId(id)?.item,
    search: (q, opts) => hybridSearch(core, q, opts),

    async contextFor(agent: AgentDefinition, query: string, maxTokens?: number): Promise<string[]> {
      const budget = maxTokens ?? core.limits.contextTokens;
      const out: string[] = [];
      const snapshot = snapshotFor(agent, budget);
      let used = 0;
      if (snapshot) {
        out.push(snapshot);
        used += estimateTokens(snapshot);
      }
      if (!query.trim()) return out;
      const remaining = budget - used - estimateTokens(core.prompts.render("recall", { items: "" }));
      if (remaining < 40) return out;
      const hits = await hybridSearch(
        core,
        { query, kinds: RECALL_KINDS, limit: 8, maxTokens: remaining },
        { visibleTo: { agentId: agent.id, teamId: agent.teamId }, excludeUntrusted: true, format: recallLine, countUse: true },
      );
      if (hits.length > 0) out.push(core.prompts.render("recall", { items: hits.map(recallLine).join("\n") }));
      return out;
    },

    captureFromTurn: (agent: AgentDefinition, transcript: ChatMessage[], runId: string) => captureFromTurn(core, agent, transcript, runId),
    journal: (limit = 100) => core.repo.journal(limit),
    undo: (journalId, actor) => core.undo(journalId, actor),
    forget: (id, actor) => core.forget(id, actor),
    dream: () => dream(core),
    editCore: (target, ops, actor) => core.editCore(target, ops, actor),
    coreEntries,
    undoBatch: (batchId, actor) => core.undoBatch(batchId, actor),
    entities: () => core.entities(),
    upsertEntity: (e) => core.upsertEntity(e),
    history: (itemId) =>
      core.db
        .all<{ id: string }>("SELECT id FROM memory_journal WHERE item_id = ? ORDER BY seq DESC", [itemId])
        .flatMap((r) => core.repo.journalEntry(r.id) ?? []),
    syncFiles: () => core.syncAll(),
    refreshSnapshot: (agentId) => {
      if (agentId) snapshots.delete(agentId);
      else snapshots.clear();
    },
    flush: () => core.flush(),
  };
  return service;
}

/** Removes "### heading" lines whose section has no content. */
function dropEmptySections(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("### ")) {
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      const next = lines[j];
      if (next === undefined || next.startsWith("### ") || next.startsWith("</")) continue;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+(<\/[\w-]+>)\s*$/, "\n$1");
}
