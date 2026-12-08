// Catch-up of missed runs (count slots up to a cap, collapse them into one late run, book the misses as one line)
// ports the design of Hermes Agent cron/missed_runs.py (MIT, Copyright (c) 2025 Nous Research).
import { watch, type FSWatcher } from "node:fs";
import { newId, Routine, type Notifier, type Task } from "@teambot/contracts";
import { fromJson, toJson } from "@teambot/store";
import { PermanentJobError, WaitRequest } from "./errors.ts";
import { translator } from "./i18n.ts";
import { MIGRATIONS } from "./migrations.ts";
import { defaultPromptsDir } from "./prompts.ts";
import { JobStore, SIGNALS_KEY } from "./queue.ts";
import { createRoutineHandler, isTerminalTask, ROUTINE_JOB_KIND, taskSignal } from "./routine-handler.ts";
import { isPollTrigger, isTimeTrigger, normalizeWebhookPath, routineSlotSource, slotsUntil, validateTrigger, type ScheduleContext } from "./schedule.ts";
import type { AutomationJobHandler, AutomationScheduler, FetchLike, JobControl, JobRecord, PauseScope, SchedulerDeps, SummaryEntry, WebhookResult } from "./types.ts";
import { diffSnapshots, fetchText, lineDiff, pageText, parseFeed, sha256, snapshotFolder, type FolderSnapshot } from "./watchers.ts";

type Handler = AutomationJobHandler;

interface RunningJob {
  controller: AbortController;
  promise: Promise<void>;
  reason?: "cancel" | "shutdown" | "lost";
  waitOn?: string;
  leaseUntil: number;
}

interface WatchState {
  state: Record<string, unknown>;
  nextPollAt?: string;
}

const MAX_WEBHOOK_BYTES = 256 * 1024;
const HOUR = 3_600_000;
const EMAIL_POLL_TIMEOUT_MS = 60_000;

/** Settles with `p`, or rejects as soon as `signal` aborts, so a source that never answers cannot hang stop(). */
function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const defaultBackoff = (attempt: number) => Math.min(30_000 * 2 ** Math.max(0, attempt - 1), HOUR);

export function createScheduler(deps: SchedulerDeps): AutomationScheduler {
  const { db, bus } = deps;
  const o = deps.options ?? {};
  const clock = deps.now ?? (() => new Date());
  const nowMs = () => clock().getTime();
  const iso = (offset = 0) => new Date(nowMs() + offset).toISOString();
  const pollMs = o.pollMs ?? 1000;
  const leaseMs = o.leaseMs ?? 60_000;
  const maxConcurrent = o.maxConcurrent ?? 4;
  const perQueue = o.perQueue ?? maxConcurrent;
  const agentQueue = 1;
  const backoff = o.backoffMs ?? defaultBackoff;
  const graceMs = o.graceMs ?? 5 * 60_000;
  const pollEvery = (o.pollMinutes ?? 15) * 60_000;
  const maxCatchUp = o.maxCatchUpRuns ?? 50;
  const retentionDays = o.retentionDays ?? 30;
  const signalTtlDays = o.signalTtlDays ?? 7;
  const shutdownGraceMs = o.shutdownGraceMs ?? 10_000;
  const folderDebounceMs = o.folderDebounceMs ?? 2000;
  const wakeLeadMs = o.wakeLeadMs ?? 2 * 60_000;
  const routineMaxAttempts = o.routineMaxAttempts ?? 2;
  const tz = deps.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const t = translator(deps.locale ?? "nl");
  const fetchFn: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const log = deps.logger ?? { info: () => {}, warn: (m: string, d?: object) => console.warn(`[automation] ${m}`, d ?? ""), error: (m: string, d?: object) => console.error(`[automation] ${m}`, d ?? "") };

  db.migrate("automation", MIGRATIONS);
  const store = new JobStore(db, clock);
  const owner = newId("wrk");
  const handlers = new Map<string, { fn: Handler; timeoutMs?: number }>();
  const running = new Map<string, RunningJob>();
  const polls = new Map<string, Promise<void>>();
  const folders = new Map<string, { watcher: FSWatcher; timer?: ReturnType<typeof setTimeout> }>();
  let pollAbort = new AbortController();
  let unsubs: (() => void)[] = [];
  let interval: ReturnType<typeof setInterval> | undefined;
  let started = false;
  let kickScheduled = false;
  let lastHousekeeping = 0;
  let lastWake: string | undefined;
  let wakeChain: Promise<void> = Promise.resolve();
  let warnedNoEmail = false;
  const brokenRoutines = new Map<string, string>();

  // ── routines storage ──────────────────────────────────────────────────────────────────
  const goalCron: ScheduleContext["goalCron"] = (goalId) => ({ expr: deps.goals?.get(goalId)?.reviewCron ?? "0 8 * * 1", tz });

  const loadRoutine = (id: string): Routine | undefined => {
    const row = db.get<{ json: string }>("SELECT json FROM automation_routines WHERE id = ?", [id]);
    return row ? Routine.parse(JSON.parse(row.json)) : undefined;
  };
  const allRoutines = (): Routine[] =>
    db.all<{ json: string }>("SELECT json FROM automation_routines ORDER BY id").map((r) => Routine.parse(JSON.parse(r.json)));
  const saveRoutine = (r: Routine): void => {
    db.run(
      `INSERT INTO automation_routines (id, json, next_run_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
      [r.id, toJson(r), r.enabled && r.nextRunAt ? r.nextRunAt : null, iso()],
    );
  };

  const getWatch = (routineId: string): WatchState | undefined => {
    const row = db.get<{ state: string; next_poll_at: string | null }>("SELECT state, next_poll_at FROM automation_watch_state WHERE routine_id = ?", [routineId]);
    if (!row) return undefined;
    const w: WatchState = { state: fromJson<Record<string, unknown>>(row.state, {}) };
    if (row.next_poll_at) w.nextPollAt = row.next_poll_at;
    return w;
  };
  const setWatch = (routineId: string, state: Record<string, unknown>, nextPollAt?: string) => {
    db.run(
      `INSERT INTO automation_watch_state (routine_id, state, next_poll_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(routine_id) DO UPDATE SET state = excluded.state, next_poll_at = excluded.next_poll_at, updated_at = excluded.updated_at`,
      [routineId, toJson(state), nextPollAt ?? null, iso()],
    );
  };

  // ── summary + notifications ───────────────────────────────────────────────────────────
  const addSummary = (kind: SummaryEntry["kind"], r: Pick<Routine, "id" | "agentId" | "name"> | undefined, data: Record<string, unknown>) => {
    db.run("INSERT INTO automation_summary (id, at, routine_id, agent_id, kind, data) VALUES (?, ?, ?, ?, ?, ?)", [
      newId("sum"),
      iso(),
      r?.id ?? null,
      r?.agentId ?? null,
      kind,
      toJson(r ? { routineName: r.name, ...data } : data),
    ]);
  };
  const lastSummary = (routineId: string, kinds: SummaryEntry["kind"][]): SummaryEntry | undefined => {
    const row = db.get<{ id: string; at: string; routine_id: string; agent_id: string | null; kind: SummaryEntry["kind"]; data: string }>(
      `SELECT * FROM automation_summary WHERE routine_id = ? AND kind IN (${kinds.map(() => "?").join(",")}) ORDER BY at DESC, rowid DESC LIMIT 1`,
      [routineId, ...kinds],
    );
    return row ? rowToSummary(row) : undefined;
  };
  const notify = (n: Parameters<Notifier["notify"]>[0], agentId?: string) => {
    if (deps.notifier) deps.notifier.notify(n);
    else bus.publish({ type: "notification", data: n, ...(agentId ? { agentId } : {}) });
  };
  const system = (level: "info" | "warn" | "error", message: string) => bus.publish({ type: "system", data: { level, message } });

  // ── wake timer ────────────────────────────────────────────────────────────────────────
  const syncWake = () => {
    const timer = deps.wakeTimer;
    if (!timer) return;
    const now = nowMs();
    let next: number | undefined;
    for (const r of allRoutines()) {
      if (!r.enabled || !r.wakePc || !r.nextRunAt) continue;
      const at = Date.parse(r.nextRunAt) - wakeLeadMs;
      if (at > now && (next === undefined || at < next)) next = at;
    }
    const key = next === undefined ? "none" : new Date(next).toISOString();
    if (key === lastWake) return;
    lastWake = key;
    wakeChain = wakeChain
      .then(() => (next === undefined ? timer.clear() : timer.set(new Date(next))))
      .catch((err: unknown) => {
        lastWake = undefined;
        log.warn("wake timer update failed", { error: String(err) });
      });
  };

  // ── firing routines ───────────────────────────────────────────────────────────────────
  const isAgentPaused = (agentId: string) => store.pauses().agents.has(agentId);

  const enqueueRun = (r: Routine, extra: Record<string, unknown>): JobRecord => {
    const job = store.enqueue({
      queue: `agent:${r.agentId}`,
      kind: ROUTINE_JOB_KIND,
      agentId: r.agentId,
      routineId: r.id,
      maxAttempts: routineMaxAttempts,
      payload: { routineId: r.id, agentId: r.agentId, routineName: r.name, trigger: r.trigger.kind, firedAt: iso(), ...extra },
    });
    bus.publish({ type: "routine.fired", agentId: r.agentId, data: { routineId: r.id, jobId: job.id } });
    return job;
  };

  /** Fires an event-triggered routine (webhook, feed, page, folder, email, app event). */
  const fireEvent = (r: Routine, event: Record<string, unknown>, eventSource: string): JobRecord | undefined => {
    if (!r.enabled) return undefined;
    if (isAgentPaused(r.agentId)) {
      addSummary("skipped-paused", r, { eventSource });
      return undefined;
    }
    const job = enqueueRun(r, { event, eventSource, scheduledFor: iso() });
    saveRoutine({ ...r, lastRunAt: iso() });
    kick();
    return job;
  };

  /** One broken routine (e.g. a goal whose reviewCron no longer parses) is reported once and skipped; the rest still run. */
  const routineBroken = (id: string, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (brokenRoutines.get(id) === message) return;
    brokenRoutines.set(id, message);
    log.error("routine cannot be scheduled", { routineId: id, error: message });
    system("error", t("routine.broken", { id, error: message.slice(0, 300) }));
  };

  const fireDueRoutines = (): boolean => {
    const now = clock();
    const due = db.all<{ id: string }>("SELECT id FROM automation_routines WHERE next_run_at IS NOT NULL AND next_run_at <= ?", [now.toISOString()]);
    let fired = false;
    for (const { id } of due) {
      try {
        if (fireRoutine(id, now)) fired = true;
        brokenRoutines.delete(id);
      } catch (err) {
        routineBroken(id, err);
      }
    }
    return fired;
  };

  const fireRoutine = (id: string, now: Date): boolean => {
    const r = loadRoutine(id);
    if (!r || !r.enabled || !r.nextRunAt) return false;
    const src = routineSlotSource(r, goalCron);
    if (!src) return false;
    const { slots, capped } = slotsUntil(src, new Date(r.nextRunAt), now, 1000);
    const latest = slots.at(-1);
    if (!latest) return false;
    const onTime = now.getTime() - latest.getTime() <= graceMs;
    const missed = onTime ? slots.length - 1 : slots.length;
    const paused = isAgentPaused(r.agentId);
    let toFire: Date[];
    if (paused) toFire = [];
    else if (missed === 0) toFire = [latest];
    else if (r.catchUp === "skip") toFire = onTime ? [latest] : [];
    else if (r.catchUp === "run-once") toFire = [latest];
    else toFire = slots.slice(-maxCatchUp);
    const next = src.next(now);
    const updated: Routine = { ...r, ...(toFire.length ? { lastRunAt: now.toISOString() } : {}) };
    if (next) updated.nextRunAt = next.toISOString();
    else delete updated.nextRunAt;
    const ok = db.tx(() => {
      const res = db.run("UPDATE automation_routines SET next_run_at = ?, json = ?, updated_at = ? WHERE id = ? AND next_run_at = ?", [
        updated.nextRunAt ?? null,
        toJson(updated),
        now.toISOString(),
        r.id,
        r.nextRunAt!,
      ]);
      if (res.changes !== 1) return false;
      for (const slot of toFire) {
        const extra: Record<string, unknown> = { scheduledFor: slot.toISOString() };
        if (r.catchUp === "run-once" && missed > 0) extra.catchUp = { missed: slots.length - 1, capped };
        if (now.getTime() - slot.getTime() > graceMs) extra.late = true;
        if (r.trigger.kind === "goal-check") extra.goalId = r.trigger.goalId;
        enqueueRun(r, extra);
      }
      return true;
    });
    if (!ok) return false;
    if (paused) addSummary("skipped-paused", r, { count: slots.length, capped });
    else if (toFire.length < slots.length) addSummary("missed", r, { count: slots.length - toFire.length, capped, policy: r.catchUp, from: r.nextRunAt });
    return true;
  };

  // ── polling triggers ──────────────────────────────────────────────────────────────────
  const pollFailed = (r: Routine, state: Record<string, unknown>, err: unknown) => {
    const errors = (typeof state.errors === "number" ? state.errors : 0) + 1;
    const message = err instanceof Error ? err.message : String(err);
    setWatch(r.id, { ...state, errors, lastError: message }, iso(Math.min(pollEvery * 2 ** Math.min(errors, 4), 4 * HOUR)));
    if (errors === 3) {
      addSummary("watch-error", r, { error: message });
      notify({ title: t("watch.error.title", { name: r.name }), body: message.slice(0, 500), priority: "low", reason: "info" }, r.agentId);
    }
  };

  /** The routine as it is now, if a poll that started for `r` may still act on it. */
  const stillWatched = (r: Routine): Routine | undefined => {
    const current = loadRoutine(r.id);
    return current && current.enabled && JSON.stringify(current.trigger) === JSON.stringify(r.trigger) ? current : undefined;
  };

  const pollOnce = async (r: Routine): Promise<void> => {
    const prev = getWatch(r.id)?.state ?? {};
    const next = iso(pollEvery);
    const tr = r.trigger;
    try {
      if (tr.kind === "feed") {
        const xml = await fetchText(fetchFn, tr.url, pollAbort.signal);
        const current = stillWatched(r);
        if (!current) return;
        const items = parseFeed(xml);
        const seen = new Set(Array.isArray(prev.seen) ? (prev.seen as string[]) : []);
        const fresh = prev.initialized ? items.filter((i) => !seen.has(i.id)) : [];
        const ids = [...items.map((i) => i.id), ...seen].filter((v, i, a) => a.indexOf(v) === i).slice(0, 500);
        setWatch(r.id, { initialized: true, seen: ids }, next);
        if (fresh.length) fireEvent(current, { url: tr.url, items: fresh.slice(0, 20) }, `feed:${tr.url}`);
      } else if (tr.kind === "page-change") {
        const html = await fetchText(fetchFn, tr.url, pollAbort.signal);
        const current = stillWatched(r);
        if (!current) return;
        const text = pageText(html, tr.selector);
        const hash = sha256(text);
        setWatch(r.id, { hash, text: text.slice(0, 20_000) }, next);
        if (typeof prev.hash === "string" && prev.hash !== hash) {
          const diff = lineDiff(typeof prev.text === "string" ? prev.text : "", text);
          fireEvent(current, { url: tr.url, ...(tr.selector ? { selector: tr.selector } : {}), ...diff }, `page:${tr.url}`);
        }
      } else if (tr.kind === "email") {
        if (!deps.email) {
          if (!warnedNoEmail) system("warn", t("email.noSource"));
          warnedNoEmail = true;
          setWatch(r.id, prev, next);
          return;
        }
        const signal = AbortSignal.any([pollAbort.signal, AbortSignal.timeout(EMAIL_POLL_TIMEOUT_MS)]);
        const res = await abortable(deps.email.poll(tr.filter, typeof prev.cursor === "string" ? prev.cursor : undefined, signal), signal);
        const current = stillWatched(r);
        if (!current) return;
        setWatch(r.id, { initialized: true, ...(res.cursor ? { cursor: res.cursor } : {}) }, next);
        if (prev.initialized && res.messages.length) fireEvent(current, { messages: res.messages.slice(0, 20) }, "email");
      }
    } catch (err) {
      if (pollAbort.signal.aborted || !stillWatched(r)) return;
      pollFailed(r, prev, err);
    }
  };

  const startPolls = () => {
    const due = db.all<{ json: string }>(
      `SELECT r.json FROM automation_routines r LEFT JOIN automation_watch_state w ON w.routine_id = r.id
       WHERE json_extract(r.json, '$.trigger.kind') IN ('feed', 'page-change', 'email') AND json_extract(r.json, '$.enabled') = 1
         AND (w.next_poll_at IS NULL OR w.next_poll_at <= ?)`,
      [iso()],
    );
    for (const row of due) {
      let r: Routine;
      try {
        r = Routine.parse(JSON.parse(row.json));
      } catch (err) {
        routineBroken(String(fromJson<{ id?: unknown }>(row.json, {}).id ?? "?"), err);
        continue;
      }
      if (!isPollTrigger(r.trigger) || polls.has(r.id) || isAgentPaused(r.agentId)) continue;
      const p = pollOnce(r).finally(() => polls.delete(r.id));
      polls.set(r.id, p);
    }
  };

  // ── folder triggers ───────────────────────────────────────────────────────────────────
  const folderSnapshot = (r: Routine): FolderSnapshot | undefined => (getWatch(r.id)?.state.snapshot as FolderSnapshot | undefined) ?? undefined;

  const checkFolder = (r: Routine, catchUp: boolean) => {
    if (r.trigger.kind !== "folder") return;
    if (store.hasActive(r.id)) return;
    const before = folderSnapshot(r);
    const after = snapshotFolder(r.trigger.path);
    setWatch(r.id, { snapshot: after });
    if (!before) return;
    const changes = diffSnapshots(before, after);
    if (!changes.length || (catchUp && r.catchUp === "skip")) return;
    fireEvent(r, { path: r.trigger.path, changes, ...(catchUp ? { whileOffline: true } : {}) }, `folder:${r.trigger.path}`);
  };

  const stopFolder = (id: string) => {
    const f = folders.get(id);
    if (!f) return;
    if (f.timer) clearTimeout(f.timer);
    f.watcher.close();
    folders.delete(id);
  };

  /** Starts the watcher first, so a missing folder counts as a failure (backoff, retried, reported after 3). */
  const startFolder = (r: Routine) => {
    stopFolder(r.id);
    if (r.trigger.kind !== "folder" || !r.enabled) return;
    try {
      const watcher = watch(r.trigger.path, { recursive: true }, () => {
        const f = folders.get(r.id);
        if (!f) return;
        if (f.timer) clearTimeout(f.timer);
        f.timer = setTimeout(() => {
          f.timer = undefined;
          const current = loadRoutine(r.id);
          if (current?.enabled) checkFolder(current, false);
        }, folderDebounceMs);
      });
      watcher.on("error", (err) => {
        stopFolder(r.id);
        pollFailed(r, getWatch(r.id)?.state ?? {}, err);
      });
      folders.set(r.id, { watcher });
      checkFolder(r, true);
    } catch (err) {
      stopFolder(r.id);
      pollFailed(r, getWatch(r.id)?.state ?? {}, err);
    }
  };

  /** Folder watchers that failed (missing folder, watcher error) are retried when their backoff has passed. */
  const retryFolders = () => {
    if (!started) return;
    const due = db.all<{ id: string }>(
      `SELECT r.id FROM automation_routines r JOIN automation_watch_state w ON w.routine_id = r.id
       WHERE json_extract(r.json, '$.trigger.kind') = 'folder' AND json_extract(r.json, '$.enabled') = 1
         AND w.next_poll_at IS NOT NULL AND w.next_poll_at <= ?`,
      [iso()],
    );
    for (const { id } of due) {
      const r = folders.has(id) ? undefined : loadRoutine(id);
      if (r) startFolder(r);
    }
  };

  // ── routine results ───────────────────────────────────────────────────────────────────
  const onRoutineResult = (job: JobRecord, result: unknown) => {
    const r = job.routineId ? loadRoutine(job.routineId) : undefined;
    if (!r) return;
    const res = (result && typeof result === "object" ? result : {}) as { nothing?: unknown; summary?: unknown; important?: unknown; needsYou?: unknown };
    const summary = typeof res.summary === "string" ? res.summary : undefined;
    if (res.nothing === true) {
      addSummary("nothing", r, { jobId: job.id, ...(summary ? { summary } : {}) });
      if (!r.quietWhenNothing) notify({ title: r.name, body: summary || t("routine.nothing.body"), priority: "low", reason: "info" }, r.agentId);
    } else {
      addSummary("result", r, { jobId: job.id, ...(summary ? { summary } : {}) });
      const needsYou = res.needsYou === true;
      const important = res.important === true;
      notify(
        {
          title: r.name,
          body: summary || t("routine.done.body"),
          priority: needsYou || important ? "high" : "normal",
          reason: needsYou ? "needs-you" : important ? "important-change" : "info",
        },
        r.agentId,
      );
    }
    if (r.trigger.kind === "folder") setWatch(r.id, { snapshot: snapshotFolder(r.trigger.path) });
  };

  const onRoutineFailed = (job: JobRecord) => {
    const r = job.routineId ? loadRoutine(job.routineId) : undefined;
    if (!r) return;
    const error = job.lastError ?? "unknown error";
    const prev = lastSummary(r.id, ["failed", "result", "nothing"]);
    addSummary("failed", r, { jobId: job.id, error, attempts: job.attempts });
    if (prev?.kind === "failed" && prev.data.error === error) return;
    notify(
      { title: t("routine.failed.title", { name: r.name }), body: t("routine.failed.body", { attempts: job.attempts, error: error.slice(0, 500) }), priority: "high", reason: "needs-you" },
      r.agentId,
    );
  };

  // ── job runner ────────────────────────────────────────────────────────────────────────
  const limitFor = (queue: string) => o.queueConcurrency?.[queue] ?? (queue.startsWith("agent:") ? agentQueue : perQueue);

  const failJob = (job: JobRecord, message: string, permanent: boolean) => {
    const res = store.fail(job.id, owner, message, { permanent, backoffMs: backoff });
    if (res !== "dead") return;
    log.warn("job moved to dead letter", { jobId: job.id, kind: job.kind, error: message });
    if (job.kind === ROUTINE_JOB_KIND) onRoutineFailed(store.get(job.id)!);
  };

  const runJob = (job: JobRecord): Promise<void> => {
    const handler = handlers.get(job.kind)!;
    const controller = new AbortController();
    const entry: RunningJob = { controller, promise: Promise.resolve(), leaseUntil: nowMs() + leaseMs };
    running.set(job.id, entry);
    const lose = () => {
      if (entry.reason) return;
      entry.reason = "lost";
      controller.abort(new Error("job lease lost or job cancelled"));
    };
    const ctl: JobControl = {
      heartbeat: () => {
        if (entry.reason) return;
        if (store.renew(job.id, owner, leaseMs)) entry.leaseUntil = nowMs() + leaseMs;
        else lose();
      },
      signal: controller.signal,
      wait: (on: string): never => {
        entry.waitOn = on;
        throw new WaitRequest(on);
      },
      checkpoint: (patch) => {
        if (!store.checkpoint(job.id, owner, patch)) lose();
        job.payload = { ...job.payload, ...patch };
      },
    };
    const finish = (outcome: { ok: true; result: unknown } | { ok: false; error: unknown }) => {
      if (entry.reason === "cancel" || entry.reason === "lost") return;
      if (entry.waitOn !== undefined) {
        let parked: ReturnType<JobStore["park"]>;
        try {
          parked = store.park(job.id, owner, entry.waitOn);
        } catch (err) {
          failJob(job, err instanceof Error ? err.message : String(err), true);
          return;
        }
        if (parked === "resumed") kick();
        return;
      }
      if (outcome.ok) {
        if (store.complete(job.id, owner, outcome.result ?? null) && job.kind === ROUTINE_JOB_KIND) onRoutineResult(job, outcome.result);
        return;
      }
      if (entry.reason === "shutdown") {
        store.release(job.id, owner);
        return;
      }
      failJob(job, outcome.error instanceof Error ? outcome.error.message : String(outcome.error), outcome.error instanceof PermanentJobError);
    };
    // Opt-in only: a job is never killed for running long unless its kind asked for a timeout (Hermes #100401).
    const timer = handler.timeoutMs
      ? setTimeout(() => {
          if (entry.reason) return;
          entry.reason = "lost";
          controller.abort(new Error("job timed out"));
          running.delete(job.id);
          failJob(job, `timed out after ${handler.timeoutMs} ms`, false);
          if (started) kick();
        }, handler.timeoutMs)
      : undefined;
    entry.promise = (async () => {
      try {
        const result = await handler.fn(job, ctl);
        finish({ ok: true, result });
      } catch (error) {
        finish({ ok: false, error });
      } finally {
        if (timer) clearTimeout(timer);
        if (running.get(job.id) === entry) running.delete(job.id);
        if (started) kick();
      }
    })();
    return entry.promise;
  };

  const renewLeases = () => {
    const now = nowMs();
    for (const [id, entry] of running) {
      if (entry.reason || entry.leaseUntil - now > leaseMs / 2) continue;
      if (store.renew(id, owner, leaseMs)) entry.leaseUntil = now + leaseMs;
      else {
        entry.reason = "lost";
        entry.controller.abort(new Error("job lease lost or job cancelled"));
      }
    }
  };

  const housekeeping = () => {
    if (nowMs() - lastHousekeeping < HOUR) return;
    lastHousekeeping = nowMs();
    const purged = store.purge(retentionDays, signalTtlDays);
    db.run("DELETE FROM automation_summary WHERE at < ?", [iso(-90 * 86_400_000)]);
    if (purged.jobs > 0) system("info", t("jobs.purged", { count: purged.jobs, days: retentionDays }));
  };

  /** One synchronous scheduling pass; returns the jobs it started. */
  const pass = (): Promise<void>[] => {
    renewLeases();
    const recovered = store.recoverExpired(new Set(running.keys()));
    if (recovered.requeued.length) system("info", t("jobs.recovered", { count: recovered.requeued.length }));
    for (const dead of recovered.failed) if (dead.kind === ROUTINE_JOB_KIND) onRoutineFailed(dead);
    store.promoteTimers();
    if (fireDueRoutines()) syncWake();
    startPolls();
    retryFolders();
    housekeeping();
    const pauses = store.pauses();
    const claimed = store.claim({
      owner,
      leaseMs,
      kinds: [...handlers.keys()],
      max: maxConcurrent - running.size,
      limitFor,
      pausedQueues: pauses.queues,
      pausedAgents: pauses.agents,
    });
    return claimed.map(runJob);
  };

  const safePass = (): Promise<void>[] => {
    try {
      return pass();
    } catch (err) {
      log.error("scheduler pass failed", { error: String(err) });
      return [];
    }
  };

  function kick() {
    if (!started || kickScheduled) return;
    kickScheduled = true;
    setImmediate(() => {
      kickScheduled = false;
      if (started) safePass();
    });
  }

  const recheckWaitingTasks = () => {
    if (!deps.orchestrator) return;
    for (const key of store.waitingKeys("task:")) {
      const task = deps.orchestrator.getTask(key.slice("task:".length));
      if (!task) store.signal(key, { status: "failed", summary: `task ${key.slice("task:".length)} no longer exists` }, false);
      else if (isTerminalTask(task.status)) store.signal(key, { ...taskSignal(task) }, false);
    }
  };

  const subscribe = () => {
    unsubs.push(
      bus.subscribe(
        (e) => {
          if (e.type === "approval.resolved") api.signal(`approval:${e.data.id}`, { status: e.data.status, ...(e.data.scope ? { scope: e.data.scope } : {}) });
          if (e.type === "task.updated" && isTerminalTask(e.data.status)) api.signal(`task:${e.data.id}`, { ...taskSignal(e.data as Task) });
        },
        (e) => e.type === "approval.resolved" || e.type === "task.updated",
      ),
    );
  };

  const api: AutomationScheduler = {
    registerHandler(kind: string, handler: Handler, opts: { timeoutMs?: number } = {}) {
      handlers.set(kind, opts.timeoutMs ? { fn: handler, timeoutMs: opts.timeoutMs } : { fn: handler });
      kick();
    },

    enqueue(queue, kind, payload, opts = {}) {
      const agentId = typeof payload.agentId === "string" ? payload.agentId : queue.startsWith("agent:") ? queue.slice("agent:".length) : undefined;
      const job = store.enqueue({ queue, kind, payload, ...opts, ...(agentId ? { agentId } : {}) });
      kick();
      return job;
    },

    signal(on, data) {
      let n = store.signal(on, data, !on.startsWith("app:"));
      if (on.startsWith("app:")) {
        for (const r of allRoutines()) {
          if (r.trigger.kind === "app-event" && on === `app:${r.trigger.source}:${r.trigger.event}` && fireEvent(r, { ...(data ?? {}) }, on)) n++;
        }
      }
      if (n > 0) kick();
      return n;
    },

    routines: () => allRoutines(),

    upsertRoutine(input) {
      const prev = loadRoutine(input.id);
      const r = Routine.parse(input);
      validateTrigger(r.trigger);
      const triggerChanged = !prev || JSON.stringify(prev.trigger) !== JSON.stringify(r.trigger);
      const reEnabled = !!prev && !prev.enabled && r.enabled;
      const out: Routine = { ...r };
      if (prev?.lastRunAt) out.lastRunAt = prev.lastRunAt;
      delete out.nextRunAt;
      if (isTimeTrigger(r.trigger)) {
        if (!triggerChanged && !reEnabled && prev?.nextRunAt) out.nextRunAt = prev.nextRunAt;
        else if (r.trigger.kind === "once") {
          const at = Date.parse(r.trigger.at);
          if (at >= nowMs() - graceMs) out.nextRunAt = new Date(at).toISOString();
        } else {
          const first = routineSlotSource({ ...out, trigger: r.trigger }, goalCron)?.next(clock());
          if (first) out.nextRunAt = first.toISOString();
        }
      }
      saveRoutine(out);
      if (triggerChanged && prev) db.run("DELETE FROM automation_watch_state WHERE routine_id = ?", [r.id]);
      if (started) {
        if (out.trigger.kind === "folder" && out.enabled) startFolder(out);
        else stopFolder(out.id);
      }
      syncWake();
      kick();
      return out;
    },

    removeRoutine(id) {
      stopFolder(id);
      store.cancelScope({ routineId: id, statuses: ["queued"] });
      db.run("DELETE FROM automation_routines WHERE id = ?", [id]);
      db.run("DELETE FROM automation_watch_state WHERE routine_id = ?", [id]);
      syncWake();
    },

    calendar(fromIso, toIso) {
      const from = Date.parse(fromIso);
      const to = Date.parse(toIso);
      if (Number.isNaN(from) || Number.isNaN(to) || to < from) return [];
      const out: { routineId: string; at: string }[] = [];
      for (const r of allRoutines()) {
        if (!r.enabled || !r.nextRunAt) continue;
        try {
          const src = routineSlotSource(r, goalCron);
          if (!src) continue;
          let cursor = src.next(new Date(Math.max(from, Date.parse(r.nextRunAt)) - 1));
          for (let i = 0; cursor && cursor.getTime() <= to && i < 1000; i++) {
            out.push({ routineId: r.id, at: cursor.toISOString() });
            cursor = src.next(cursor);
          }
        } catch (err) {
          routineBroken(r.id, err);
        }
      }
      return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, 5000);
    },

    start() {
      if (started) return;
      started = true;
      if (pollAbort.signal.aborted) pollAbort = new AbortController();
      subscribe();
      recheckWaitingTasks();
      for (const r of allRoutines()) if (r.enabled && r.trigger.kind === "folder") startFolder(r);
      syncWake();
      interval = setInterval(safePass, pollMs);
      interval.unref?.();
      safePass();
    },

    async stop() {
      started = false;
      if (interval) clearInterval(interval);
      interval = undefined;
      for (const u of unsubs) u();
      unsubs = [];
      for (const id of [...folders.keys()]) stopFolder(id);
      for (const entry of running.values()) {
        if (!entry.reason) entry.reason = "shutdown";
        entry.controller.abort(new Error("scheduler stopping"));
      }
      const all = [...running.values()].map((e) => e.promise);
      await Promise.race([Promise.allSettled(all), new Promise((res) => setTimeout(res, shutdownGraceMs).unref?.())]);
      for (const id of [...running.keys()]) {
        store.release(id, owner);
        running.delete(id);
      }
      pollAbort.abort();
      await Promise.allSettled([...polls.values()]);
      await wakeChain;
    },

    getJob: (id) => store.get(id),
    jobs: (filter) => store.list(filter),

    cancel(jobId) {
      const prev = store.cancel(jobId);
      const entry = running.get(jobId);
      if (prev === "running" && entry && !entry.reason) {
        entry.reason = "cancel";
        entry.controller.abort(new Error("job cancelled"));
      }
      return prev !== undefined;
    },

    retry(jobId) {
      // A routine run is retried as a fresh run: the failed task and the signals of the old attempt are dropped.
      const fresh = store.get(jobId)?.kind === ROUTINE_JOB_KIND ? ({ taskId: _t, [SIGNALS_KEY]: _s, ...rest }: Record<string, unknown>) => rest : undefined;
      const job = store.retry(jobId, fresh);
      if (job) kick();
      return job;
    },

    deadLetters: (limit) => store.list({ status: ["failed"], limit: limit ?? 100 }),

    pause(scope) {
      store.pause(scope);
    },
    resume(scope) {
      store.resume(scope);
      kick();
    },
    stopWork(scope: PauseScope) {
      const rows = store.cancelScope(scope);
      for (const r of rows) {
        const entry = running.get(r.id);
        if (entry && !entry.reason) {
          entry.reason = "cancel";
          entry.controller.abort(new Error("stopped"));
        }
      }
      return rows.length;
    },
    paused() {
      const p = store.pauses();
      return [...[...p.queues].map((queue) => ({ queue })), ...[...p.agents].map((agentId) => ({ agentId }))];
    },

    runRoutineNow(id) {
      const r = loadRoutine(id);
      if (!r) throw new Error(`unknown routine: ${id}`);
      const job = enqueueRun(r, { scheduledFor: iso(), manual: true });
      kick();
      return job;
    },

    handleWebhook(path, body, opts = {}): WebhookResult {
      const p = normalizeWebhookPath(path);
      const json = JSON.stringify(body ?? null);
      if (Buffer.byteLength(json) > MAX_WEBHOOK_BYTES) return { matched: 0, jobIds: [], error: "too-large" };
      const matches = allRoutines().filter((r) => r.enabled && r.trigger.kind === "webhook" && normalizeWebhookPath(r.trigger.path) === p);
      if (!matches.length) return { matched: 0, jobIds: [] };
      if (opts.deliveryId && !store.remember(`webhook:${p}:${opts.deliveryId}`)) return { matched: matches.length, jobIds: [], duplicate: true };
      const jobIds: string[] = [];
      for (const r of matches) {
        const job = fireEvent(r, { path: p, body: JSON.parse(json) as unknown }, `webhook:${p}`);
        if (job) jobIds.push(job.id);
      }
      return { matched: matches.length, jobIds };
    },

    emitAppEvent(source, event, data) {
      return api.signal(`app:${source}:${event}`, data);
    },

    summary(fromIso, toIso) {
      return db
        .all<{ id: string; at: string; routine_id: string | null; agent_id: string | null; kind: SummaryEntry["kind"]; data: string }>(
          "SELECT * FROM automation_summary WHERE at >= ? AND at <= ? ORDER BY at, rowid",
          [fromIso, toIso],
        )
        .map(rowToSummary);
    },

    async tick() {
      const started_ = safePass();
      await Promise.allSettled(started_);
      await Promise.allSettled([...polls.values()]);
    },

    async idle() {
      while (running.size || polls.size) {
        await Promise.allSettled([...[...running.values()].map((e) => e.promise), ...polls.values()]);
      }
    },
  };

  if (deps.orchestrator) {
    api.registerHandler(
      ROUTINE_JOB_KIND,
      createRoutineHandler({
        orchestrator: deps.orchestrator,
        routine: loadRoutine,
        previousSummary: (id) => {
          const s = lastSummary(id, ["result", "nothing"]);
          return typeof s?.data.summary === "string" && s.data.summary ? s.data.summary : undefined;
        },
        promptsDir: deps.promptsDir ?? defaultPromptsDir(),
      }),
    );
  }

  return api;
}

function rowToSummary(row: { id: string; at: string; routine_id: string | null; agent_id: string | null; kind: SummaryEntry["kind"]; data: string }): SummaryEntry {
  const e: SummaryEntry = { id: row.id, at: row.at, kind: row.kind, data: fromJson<Record<string, unknown>>(row.data, {}) };
  if (row.routine_id) e.routineId = row.routine_id;
  if (row.agent_id) e.agentId = row.agent_id;
  return e;
}
