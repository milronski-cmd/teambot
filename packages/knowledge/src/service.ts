import {
  JOB_KIND,
  newId,
  Routine,
  RoutineResult,
  ServiceError,
  Watcher,
  type ChatMessage,
  type KnowledgeItem,
  type KnowledgeService,
  type Run,
  type Scheduler,
  type Trust,
} from "@teambot/contracts";
import { createCtx, type Ctx } from "./context.ts";
import { evaluateForwardedLink } from "./forwarded.ts";
import { t } from "./i18n.ts";
import { createLearning } from "./learning.ts";
import { runWatcherPipeline } from "./pipeline.ts";
import { expireOldProposals, reflectOnRun } from "./reflect.ts";
import { searchHits } from "./search.ts";
import { isGithubTrending, parseRepo, redditUrls } from "./sources.ts";
import { parseSelector } from "./selector.ts";
import { applyConfirmation } from "./trust.ts";
import type { KnowledgeDeps } from "./types.ts";

const HEARTBEAT_MS = 15_000;

/** The contract plus what only the composition root and this package's own tool use. */
export interface KnowledgeServiceImpl extends KnowledgeService {
  runWatcher(id: string, signal?: AbortSignal): Promise<KnowledgeItem[]>;
  /** search() with the number of independent sources that dispute each item (for the knowledge_search tool). */
  searchDetailed(query: string, agentId?: string, limit?: number): Promise<{ item: KnowledgeItem; disputes: number }[]>;
  /** An independent source confirms an item; trust rises per the rules in trust.ts. */
  confirm(itemId: string, source: { url: string; trust: Trust }): KnowledgeItem | undefined;
  /** Our own measured result (e.g. a kept change "chg_…") confirms an item: trust becomes "own-result". */
  recordOwnResult(itemId: string, ref: string): KnowledgeItem | undefined;
  /** Makes the scheduler's knowledge.watch routines match the stored watchers (called once at creation). */
  syncRoutines(): void;
  /** Stops following skill.version events. */
  close(): void;
}

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

const invalid = (message: string) => new ServiceError("invalid-watcher", 400, message);

/** Throws ServiceError 400 when the watcher cannot work. */
export function validateWatcher(w: Watcher): void {
  const target = w.target.trim();
  if (w.trust === "own-result") throw invalid(`Watcher ${w.id}: "own-result" is only given by our own measured results`);
  switch (w.kind) {
    case "rss":
    case "forum":
    case "newsletter":
      if (!isHttpUrl(target)) throw invalid(`Watcher ${w.id}: target must be an http(s) URL`);
      return;
    case "web-page":
      if (!isHttpUrl(target)) throw invalid(`Watcher ${w.id}: target must be an http(s) URL`);
      if (w.query?.trim()) {
        try {
          parseSelector(w.query);
        } catch (err) {
          throw invalid(`Watcher ${w.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    case "reddit":
      try {
        redditUrls(w);
      } catch (err) {
        throw invalid(err instanceof Error ? err.message : String(err));
      }
      return;
    case "github":
      if (!parseRepo(target) && !isGithubTrending(target) && !w.query?.trim()) throw invalid(`Watcher ${w.id}: GitHub needs "owner/repo", "trending" or a query`);
      return;
    case "hackernews":
      if (!target && !w.query?.trim()) throw invalid(`Watcher ${w.id}: Hacker News needs search terms`);
      return;
    case "youtube":
      if (!target) throw invalid(`Watcher ${w.id}: YouTube needs a channel id, playlist id or feed URL`);
      return;
    case "google-updates":
      if (target && !/^(default|google|search)$/i.test(target) && !target.split(/[\s,]+/).filter(Boolean).every(isHttpUrl)) {
        throw invalid(`Watcher ${w.id}: Google updates takes "default" or feed URLs`);
      }
      return;
  }
}

const isWatchRoutine = (r: Routine, watcherId?: string) =>
  r.job?.kind === JOB_KIND.knowledgeWatch && (watcherId === undefined || r.job.payload.watcherId === watcherId);

function watchRoutines(scheduler: Scheduler, watcherId?: string): Routine[] {
  return scheduler.routines().filter((r) => isWatchRoutine(r, watcherId));
}

function syncRoutine(ctx: Ctx, scheduler: Scheduler, w: Watcher): void {
  const [existing, ...duplicates] = watchRoutines(scheduler, w.id);
  for (const d of duplicates) scheduler.removeRoutine(d.id);
  const label = `${w.kind} · ${w.target || w.query || ""}`.trim();
  const lang = ctx.personLanguage();
  const next = Routine.parse({
    id: existing?.id ?? newId("rtn"),
    name: t(lang, "watch.routineName", { label }),
    trigger: { kind: "cron", expr: w.cron, tz: ctx.deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone },
    instruction: t(lang, "watch.routineInstruction", { source: `${w.kind} ${w.target || w.query || ""}`.trim() }),
    job: { kind: JOB_KIND.knowledgeWatch, payload: { watcherId: w.id } },
    catchUp: "run-once",
    quietWhenNothing: true,
    enabled: w.enabled,
    createdAt: existing?.createdAt ?? ctx.nowIso(),
    ...(existing?.lastRunAt ? { lastRunAt: existing.lastRunAt } : {}),
  });
  if (existing && existing.name === next.name && existing.instruction === next.instruction && existing.enabled === next.enabled && JSON.stringify(existing.trigger) === JSON.stringify(next.trigger) && !existing.agentId) return;
  scheduler.upsertRoutine(next);
}

export function createKnowledgeService(deps: KnowledgeDeps): KnowledgeServiceImpl {
  const ctx = createCtx(deps);
  const { store } = ctx;
  const learning = createLearning(ctx);
  const inflight = new Map<string, Promise<KnowledgeItem[]>>();

  const runWatcher = (id: string, signal?: AbortSignal): Promise<KnowledgeItem[]> => {
    const running = inflight.get(id);
    if (running) return running;
    const w = store.watcher(id);
    if (!w) return Promise.reject(new ServiceError("not-found", 404, `Unknown watcher: ${id}`));
    const p = runWatcherPipeline(ctx, w, signal)
      .catch((err: unknown) => {
        ctx.warn(t(ctx.personLanguage(), "warn.watcherFailed", { id, kind: w.kind, target: w.target, error: err instanceof Error ? err.message : String(err) }));
        throw err;
      })
      .finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  };

  const confirmWith = (itemId: string, source: { url: string; trust: Trust }): KnowledgeItem | undefined => {
    const stored = store.item(itemId);
    if (!stored) return undefined;
    const next = applyConfirmation(stored.item, { ...source, at: ctx.nowIso() });
    return next ? store.updateItem(next) : stored.item;
  };

  const service: KnowledgeServiceImpl = {
    watchers: () => store.watchers(),

    upsertWatcher(input) {
      const result = Watcher.safeParse(input);
      if (!result.success) throw invalid(result.error.issues.map((i) => `${i.path.join(".") || "watcher"}: ${i.message}`).join("; "));
      const parsed = result.data;
      validateWatcher(parsed);
      const previous = store.watcher(parsed.id);
      const w = previous?.lastRunAt && !parsed.lastRunAt ? { ...parsed, lastRunAt: previous.lastRunAt } : parsed;
      if (previous && (previous.kind !== w.kind || previous.target !== w.target || (previous.query ?? "") !== (w.query ?? ""))) store.clearSnapshot(w.id);
      const saved = store.putWatcher(w);
      if (deps.scheduler) syncRoutine(ctx, deps.scheduler, saved);
      return saved;
    },

    removeWatcher(id) {
      const removed = store.deleteWatcher(id);
      if (deps.scheduler) for (const r of watchRoutines(deps.scheduler, id)) deps.scheduler.removeRoutine(r.id);
      return removed;
    },

    runWatcher,

    async search(query, agentId, limit) {
      return (await searchHits(ctx, query, agentId, limit ?? 20)).map((h) => h.stored.item);
    },

    async searchDetailed(query, agentId, limit) {
      return (await searchHits(ctx, query, agentId, limit ?? 20)).map((h) => ({ item: h.stored.item, disputes: h.stored.disputes.length }));
    },

    get: (itemId) => store.item(itemId)?.item,

    async evaluateForwarded(url, agentId) {
      const res = await evaluateForwardedLink(ctx, url, agentId);
      return { ...res, proposals: await learning.settle(res.proposals) };
    },

    async reflect(run: Run, transcript: ChatMessage[]) {
      const known = store.reflected(run.id);
      const proposals = await reflectOnRun(ctx, run, transcript);
      return known ? proposals : learning.settle(proposals);
    },

    proposals(status) {
      expireOldProposals(ctx);
      return store.proposals(status);
    },

    act: (proposalId, action) => learning.act(proposalId, action),

    confirm: confirmWith,

    recordOwnResult: (itemId, ref) => confirmWith(itemId, { url: ref, trust: "own-result" }),

    syncRoutines() {
      const scheduler = deps.scheduler;
      if (!scheduler) return;
      const watchers = store.watchers();
      for (const w of watchers) syncRoutine(ctx, scheduler, w);
      const live = new Set(watchers.map((w) => w.id));
      for (const r of watchRoutines(scheduler)) if (!live.has(String(r.job?.payload.watcherId))) scheduler.removeRoutine(r.id);
    },

    close() {
      unsubscribe?.();
    },
  };

  const unsubscribe = deps.events?.subscribe(
    (e) => {
      if (e.type === "skill.version") learning.onSkillVersion(e.data);
    },
    (e) => e.type === "skill.version",
  );

  const scheduler = deps.scheduler;
  if (scheduler) {
    scheduler.registerHandler(JOB_KIND.knowledgeWatch, async (job, ctl) => {
      const fromRoutine = typeof job.payload.routineId === "string" ? scheduler.routines().find((r) => r.id === job.payload.routineId && isWatchRoutine(r)) : undefined;
      const watcherId = typeof job.payload.watcherId === "string" ? job.payload.watcherId : fromRoutine?.job?.payload.watcherId;
      if (typeof watcherId !== "string" || !watcherId) throw new Error(`${JOB_KIND.knowledgeWatch} job ${job.id} has no watcherId`);
      const w = store.watcher(watcherId);
      if (!w) {
        for (const r of watchRoutines(scheduler, watcherId)) scheduler.removeRoutine(r.id);
        return RoutineResult.parse({ nothing: true });
      }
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
        const lang = ctx.personLanguage();
        const result = RoutineResult.parse(
          items.length === 0 ? { nothing: true } : { summary: t(lang, "watch.summary", { count: String(items.length), source: `${w.kind} ${w.target || w.query || ""}`.trim() }) },
        );
        return { ...result, watcherId, itemIds: items.map((i) => i.id) };
      } finally {
        clearInterval(beat);
      }
    });
    service.syncRoutines();
  }

  return service;
}
