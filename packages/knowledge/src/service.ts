import {
  Routine,
  Watcher,
  type ChatMessage,
  type KnowledgeItem,
  type KnowledgeService,
  type LearningProposal,
  type Run,
  type Trust,
} from "@teambot/contracts";
import { createCtx, type Ctx } from "./context.ts";
import { evaluateForwardedLink } from "./forwarded.ts";
import { runWatcherPipeline } from "./pipeline.ts";
import { expireOldProposals, reflectOnRun } from "./reflect.ts";
import { searchKnowledge } from "./search.ts";
import { parseRepo, redditUrls } from "./sources.ts";
import { applyConfirmation } from "./trust.ts";
import type { KnowledgeDeps } from "./types.ts";

/** Job kind the Scheduler runs for watcher routines. Payload: { watcherId } (or { routineId }). */
export const WATCH_JOB_KIND = "knowledge.watch";
const ROUTINE_PREFIX = "rtn_knowledge_";
export const routineIdFor = (watcherId: string) => `${ROUTINE_PREFIX}${watcherId}`;
const HEARTBEAT_MS = 15_000;

/**
 * The contract plus the operations the API and other packages need that the contract does not have yet.
 * CONTRACT-PROPOSAL: add removeWatcher, setProposalStatus (API POST /learning/:id/:action), confirm, recordOwnResult
 * and get to KnowledgeService.
 */
export interface KnowledgeServiceImpl extends KnowledgeService {
  runWatcher(id: string, signal?: AbortSignal): Promise<KnowledgeItem[]>;
  removeWatcher(id: string): boolean;
  get(itemId: string): KnowledgeItem | undefined;
  setProposalStatus(id: string, status: LearningProposal["status"]): LearningProposal | undefined;
  /** An independent source confirms an item; trust rises per the rules in trust.ts. */
  confirm(itemId: string, source: { url: string; trust: Trust }): KnowledgeItem | undefined;
  /** Our own measured result (e.g. a kept change "chg_…") confirms an item: trust becomes "own-result". */
  recordOwnResult(itemId: string, ref: string): KnowledgeItem | undefined;
  /** Re-registers every watcher as a Scheduler routine (called once at creation). */
  syncRoutines(): void;
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function validateWatcher(w: Watcher): void {
  const target = w.target.trim();
  switch (w.kind) {
    case "rss":
    case "forum":
    case "newsletter":
    case "web-page":
      if (!isHttpUrl(target)) throw new Error(`Watcher ${w.id}: target must be an http(s) URL`);
      return;
    case "reddit":
      redditUrls(w);
      return;
    case "github":
      if (!parseRepo(target) && !w.query?.trim()) throw new Error(`Watcher ${w.id}: GitHub needs "owner/repo" or a query`);
      return;
    case "hackernews":
      if (!target && !w.query?.trim()) throw new Error(`Watcher ${w.id}: Hacker News needs search terms`);
      return;
    case "youtube":
      if (!target) throw new Error(`Watcher ${w.id}: YouTube needs a channel id, playlist id or feed URL`);
      return;
    case "google-updates":
      return;
  }
}

function syncRoutine(ctx: Ctx, w: Watcher): void {
  const scheduler = ctx.deps.scheduler;
  if (!scheduler) return;
  const id = routineIdFor(w.id);
  const existing = scheduler.routines().find((r) => r.id === id);
  scheduler.upsertRoutine(
    Routine.parse({
      id,
      name: `knowledge · ${w.kind} · ${w.target || w.query || ""}`.trim(),
      agentId: w.agentIds[0] ?? ctx.deps.systemAgentId ?? "system",
      trigger: { kind: "cron", expr: w.cron, tz: ctx.deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone },
      instruction: `${WATCH_JOB_KIND} ${w.id}`,
      taskType: WATCH_JOB_KIND,
      catchUp: "run-once",
      quietWhenNothing: true,
      enabled: w.enabled,
      createdAt: existing?.createdAt ?? ctx.now().toISOString(),
      ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
    }),
  );
}

export function createKnowledgeService(deps: KnowledgeDeps): KnowledgeServiceImpl {
  const ctx = createCtx(deps);
  const { store } = ctx;
  const inflight = new Map<string, Promise<KnowledgeItem[]>>();

  const runWatcher = (id: string, signal?: AbortSignal): Promise<KnowledgeItem[]> => {
    const running = inflight.get(id);
    if (running) return running;
    const w = store.watcher(id);
    if (!w) return Promise.reject(new Error(`Unknown watcher: ${id}`));
    const p = runWatcherPipeline(ctx, w, signal)
      .catch((err: unknown) => {
        ctx.warn(`knowledge watcher ${id} (${w.kind} ${w.target}) failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      })
      .finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  };

  const confirmWith = (itemId: string, source: { url: string; trust: Trust }): KnowledgeItem | undefined => {
    const stored = store.item(itemId);
    if (!stored) return undefined;
    const next = applyConfirmation(stored.item, { ...source, at: ctx.now().toISOString() });
    return next ? store.updateItem(next) : stored.item;
  };

  const service: KnowledgeServiceImpl = {
    watchers: () => store.watchers(),

    upsertWatcher(input) {
      const parsed = Watcher.parse(input);
      validateWatcher(parsed);
      const previous = store.watcher(parsed.id);
      const w = previous?.lastRunAt && !parsed.lastRunAt ? { ...parsed, lastRunAt: previous.lastRunAt } : parsed;
      if (previous && (previous.kind !== w.kind || previous.target !== w.target)) store.clearSnapshot(w.id);
      const saved = store.putWatcher(w);
      syncRoutine(ctx, saved);
      return saved;
    },

    removeWatcher(id) {
      const removed = store.deleteWatcher(id);
      if (removed) deps.scheduler?.removeRoutine(routineIdFor(id));
      return removed;
    },

    runWatcher,

    search: (query, agentId, limit) => searchKnowledge(ctx, query, agentId, limit ?? 20),

    get: (itemId) => store.item(itemId)?.item,

    evaluateForwarded: (url, agentId) => evaluateForwardedLink(ctx, url, agentId),

    reflect: (run: Run, transcript: ChatMessage[]) => reflectOnRun(ctx, run, transcript),

    proposals(status) {
      expireOldProposals(ctx);
      return store.proposals(status);
    },

    setProposalStatus: (id, status) => store.setProposalStatus(id, status),

    confirm: confirmWith,

    recordOwnResult: (itemId, ref) => confirmWith(itemId, { url: ref, trust: "own-result" }),

    syncRoutines() {
      const watchers = store.watchers();
      for (const w of watchers) syncRoutine(ctx, w);
      const scheduler = deps.scheduler;
      if (!scheduler) return;
      const live = new Set(watchers.map((w) => routineIdFor(w.id)));
      for (const r of scheduler.routines()) if (r.id.startsWith(ROUTINE_PREFIX) && !live.has(r.id)) scheduler.removeRoutine(r.id);
    },
  };

  if (deps.scheduler) {
    deps.scheduler.registerHandler(WATCH_JOB_KIND, async (job, ctl) => {
      const routineId = typeof job.payload.routineId === "string" && job.payload.routineId.startsWith(ROUTINE_PREFIX) ? job.payload.routineId : undefined;
      const watcherId = typeof job.payload.watcherId === "string" ? job.payload.watcherId : routineId?.slice(ROUTINE_PREFIX.length);
      if (!watcherId) throw new Error(`${WATCH_JOB_KIND} job ${job.id} has no watcherId`);
      const beat = setInterval(() => {
        try {
          ctl.heartbeat();
        } catch {
          // A throw inside a timer would be uncaught and take the engine down.
        }
      }, HEARTBEAT_MS);
      beat.unref?.();
      try {
        const items = await runWatcher(watcherId, ctl.signal);
        return { watcherId, newItems: items.length, itemIds: items.map((i) => i.id) };
      } finally {
        clearInterval(beat);
      }
    });
    service.syncRoutines();
  }

  return service;
}
