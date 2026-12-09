import type { AgentDefinition, ChatMessage, Clock, DreamResult, Entity, MemoryHit, MemoryItem, MemoryKind, MemorySearch, MemoryService } from "@teambot/contracts";
import type { z } from "zod";
import { captureFromTurn, storeChecked } from "./capture.ts";
import { MemoryCore, type CoreOp, type CoreTarget, type EntityInput, type MemoryDeps, type MemoryLimits } from "./core.ts";
import { dream } from "./dream.ts";
import { MemoryError } from "./errors.ts";
import { isWebSourced, neutralizeTags } from "./fence.ts";
import { charCount, fileFor } from "./markdown.ts";
import { hybridSearch, type SearchOptions } from "./search.ts";
import { estimateTokens } from "./text.ts";

const RECALL_KINDS: MemoryKind[] = ["fact", "entity", "episode", "lesson", "knowledge"];
/** Frozen session snapshots kept at most (least recently used ones are dropped first). */
const MAX_SESSIONS = 500;

/**
 * MemoryService plus what only memory's own tools, the dashboard glue and the composition root use: bounded core
 * edits, entities, file sync, snapshot refresh and flush.
 */
export interface TeamBotMemory extends MemoryService {
  search(q: z.input<typeof MemorySearch>, opts?: SearchOptions): Promise<MemoryHit[]>;
  /** Hermes-style batch edit of profile (USER.md) or a core MEMORY.md; all-or-nothing against the char limit. */
  editCore(target: CoreTarget, ops: CoreOp[], actor: string): { usage: string; entryCount: number; changed: number };
  /** Current entries of a bounded file, with usage. */
  coreEntries(target: CoreTarget): { entries: MemoryItem[]; usage: string; chars: number; limit: number };
  entities(): Entity[];
  /** Explicit create/update (kept for good); links the items that name it. */
  upsertEntity(e: EntityInput): Entity;
  /** Pull hand edits of the Markdown files into SQLite. Returns the number of changes. */
  syncFiles(): number;
  /** Drop frozen snapshots (one session's, or all) so the next contextFor() shows the latest profile/core memory. */
  refreshSnapshot(sessionId?: string): void;
  /** Wait for pending embeddings. */
  flush(): Promise<void>;
  /** Markdown files whose write failed; they are written again after the next memory write. */
  pendingFiles(): string[];
  /** Stored but flagged as possible prompt injection: never recalled, never shown to agents. */
  flagged(id: string): boolean;
  readonly vectorBackend: "sqlite-vec" | "js";
  readonly limits: MemoryLimits;
  /** The clock memory stamps its writes with (deps.now). */
  readonly clock: Clock;
}

export function createMemoryService(deps: MemoryDeps): TeamBotMemory {
  const core = new MemoryCore(deps);
  core.syncAll();
  const snapshots = new Map<string, { text: string | undefined; servedAt: number }>();
  const captures = new Map<string, Promise<unknown>>();

  const recallLine = (h: MemoryHit): string => {
    const it = h.item;
    const raw = neutralizeTags((it.title && !it.content.startsWith(it.title) ? `${it.title}: ` : "") + it.content).replace(/\s+/g, " ").trim();
    const text = raw.length > 500 ? `${raw.slice(0, 497)}...` : raw;
    const src = [it.source.kind, it.source.title, it.source.url, it.source.at.slice(0, 10)].filter(Boolean).map((x) => neutralizeTags(String(x))).join(", ");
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
      vars[name] = c ? c.entries.map((e) => neutralizeTags(e.content)).join("\n§\n") : "";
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

  /**
   * Profile + core memory. With a sessionId (task id for tasks, thread id for chats) the snapshot is frozen for that
   * session while its turns keep coming (the prompt prefix stays the same, so the provider's prompt cache holds);
   * after an idle gap longer than limits.snapshotIdleMs the next turn gets a fresh one. Without a sessionId: fresh.
   */
  const snapshotFor = (agent: AgentDefinition, maxTokens: number, sessionId: string | undefined): string | undefined => {
    let text: string | undefined;
    if (!sessionId) text = renderSnapshot(agent, Number.MAX_SAFE_INTEGER);
    else {
      const key = `${agent.id}\u0000${sessionId}`;
      const nowMs = core.clock().getTime();
      const cached = snapshots.get(key);
      text = cached && nowMs - cached.servedAt < core.limits.snapshotIdleMs ? cached.text : renderSnapshot(agent, Number.MAX_SAFE_INTEGER);
      snapshots.delete(key);
      snapshots.set(key, { text, servedAt: nowMs });
      while (snapshots.size > MAX_SESSIONS) snapshots.delete(snapshots.keys().next().value!);
    }
    if (!text || estimateTokens(text) <= maxTokens) return text;
    return renderSnapshot(agent, maxTokens);
  };

  const renderRecall = (hits: MemoryHit[]): string => {
    const trusted = hits.filter((h) => !isWebSourced(h.item));
    const web = hits.filter((h) => isWebSourced(h.item));
    const untrusted = web.length > 0 ? core.prompts.render("untrusted", { items: web.map(recallLine).join("\n") }) : "";
    return tidy(core.prompts.render("recall", { items: trusted.map(recallLine).join("\n"), untrusted }));
  };

  const service: TeamBotMemory = {
    get vectorBackend() {
      return core.vectorBackend;
    },
    get limits() {
      return core.limits;
    },
    get clock() {
      return core.clock;
    },
    write: (item, actor) => core.write(item, actor),
    remember: (item, actor) =>
      core.exclusive(async () => {
        const scope = item.scope;
        const res = await storeChecked(core, item, {
          filter: { now: core.iso(), scope },
          ...(scope.level === "private" ? { agentId: scope.agentId } : {}),
          fromUser: item.source.kind === "user",
          actor,
        });
        if (res.stored) await core.embedNow(res.item.id);
        return res;
      }),
    supersede: (oldId, next, actor) => core.supersede(oldId, next, actor),
    get: (id) => core.repo.byId(id)?.item,
    search: (q, opts) => hybridSearch(core, q, opts),

    async contextFor(agent, query, opts = {}) {
      const budget = opts.maxTokens ?? core.limits.contextTokens;
      const out: string[] = [];
      const snapshot = snapshotFor(agent, budget, opts.sessionId);
      let used = 0;
      if (snapshot) {
        out.push(snapshot);
        used += estimateTokens(snapshot);
      }
      if (!query.trim()) return out;
      const frame = estimateTokens(core.prompts.render("recall", { items: "", untrusted: core.prompts.render("untrusted", { items: "" }) }));
      const remaining = budget - used - frame;
      if (remaining < 40) return out;
      const hits = await hybridSearch(
        core,
        { query, kinds: RECALL_KINDS, limit: 8, maxTokens: remaining },
        { visibleTo: { agentId: agent.id, teamId: agent.teamId }, excludeUntrusted: true, format: recallLine, countUse: true },
      );
      if (hits.length > 0) out.push(renderRecall(hits));
      return out;
    },

    captureFromTurn(agent: AgentDefinition, transcript: ChatMessage[], runId: string) {
      const prev = captures.get(agent.id) ?? Promise.resolve();
      const run = prev.then(() => captureFromTurn(core, agent, transcript, runId));
      const tail = run.catch(() => undefined);
      captures.set(agent.id, tail);
      void tail.then(() => {
        if (captures.get(agent.id) === tail) captures.delete(agent.id);
      });
      return run;
    },
    journal: (limit = 100) => core.repo.journal(limit),
    history: (itemId) => core.repo.history(itemId),
    undo: (journalId, actor) => core.undo(journalId, actor),
    undoBatch: (batchId, actor) => core.undoBatch(batchId, actor),
    forget: (id, actor) => core.forget(id, actor),
    dream: (): Promise<DreamResult> => dream(core),
    editCore: (target, ops, actor) => core.editCore(target, ops, actor),
    coreEntries,
    entities: () => core.entities(),
    upsertEntity: (e) => core.upsertEntity(e),
    syncFiles: () => core.syncAll(),
    refreshSnapshot: (sessionId) => {
      if (sessionId === undefined) snapshots.clear();
      else for (const key of [...snapshots.keys()]) if (key.endsWith(`\u0000${sessionId}`)) snapshots.delete(key);
    },
    flush: () => core.flush(),
    pendingFiles: () => core.pendingFiles(),
    flagged: (id) => core.repo.byId(id)?.untrusted ?? false,
  };
  return service;
}

/** Collapses the blank lines an empty template slot leaves behind. */
function tidy(text: string): string {
  return text.replace(/\n{3,}/g, "\n\n").replace(/\n+(<\/[\w-]+>)\s*$/, "\n$1");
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
  return tidy(out.join("\n"));
}
