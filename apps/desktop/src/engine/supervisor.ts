// Adapted from OpenMausBot electron/server-supervisor.mjs (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import { errorText, silentLog, type Log } from "../log.ts";
import type { EngineClient } from "./client.ts";
import { isHostMessage, type EngineRefusal } from "./host.ts";

export type EngineState =
  | { kind: "idle" }
  | { kind: "starting"; attempt: number }
  | { kind: "running"; mode: "own"; version?: string; pid?: number }
  | { kind: "running"; mode: "external"; version?: string }
  | { kind: "restarting"; attempt: number; delayMs: number; detail: string }
  | { kind: "failed"; detail: string; reason?: EngineRefusal; port?: number }
  | { kind: "stopped"; detail?: string };

/** The part of Electron's UtilityProcess the supervisor uses. */
export interface EngineChild {
  readonly pid?: number | undefined;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: "exit", listener: (code: number) => void): unknown;
  on(event: "message", listener: (message: unknown) => void): unknown;
}

export interface EngineSupervisorDeps {
  client: Pick<EngineClient, "health" | "baseUrl">;
  /**
   * Graceful stop over HTTP (client.shutdown = POST /system/shutdown) before engine.stop goes to the host. Without
   * it the host still stops the engine through EngineHandle.stop().
   */
  requestShutdown?: () => Promise<boolean>;
  /** Forks the engine host (main.ts: utilityProcess.fork of engine-host.ts). */
  fork: () => EngineChild;
  log?: Log;
  /** Attach to an engine that already answers (the Scheduled Task) instead of forking one. Default true. */
  attachExisting?: boolean;
  /**
   * When the engine runs as a Scheduled Task, the shell may start before it at sign-in: wait this long for it to
   * answer before forking an own engine (which would otherwise take its port). Read at every start().
   */
  externalWaitMs?: () => number;
  bootTimeoutMs?: number;
  healthPollMs?: number;
  /** Delays between start attempts; when spent the state is "failed" until start() is called again. */
  retryDelaysMs?: readonly number[];
  /** A run this long resets the retry budget. */
  stableUptimeMs?: number;
  stopTimeoutMs?: number;
  /** recheck() of an own engine: this many failed /health probes, this far apart, before its process is ended. */
  probeCount?: number;
  probeGapMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface EngineSupervisor {
  /** Never throws: failures end in state "failed" so the shell stays up and can show why. */
  start(): Promise<EngineState>;
  restart(): Promise<EngineState>;
  /** Graceful stop of an own engine (message, then kill after a timeout). Leaves an external engine alone. */
  stop(detail?: string): Promise<void>;
  /** Hard stop of an own engine without restart (stop-all fallback). False when there is no own child. */
  kill(detail: string): boolean;
  /**
   * The event stream dropped while the engine counted as running. External engine gone: start (attach or fork)
   * again. Own engine that keeps failing /health (hung, or shut down from elsewhere while its process lingers):
   * end its process; the usual restart-after-exit takes over.
   */
  recheck(): Promise<EngineState>;
  state(): EngineState;
  owns(): boolean;
  onState(listener: (s: EngineState) => void): () => void;
}

type Failure = { detail: string; reason?: EngineRefusal; port?: number };
type Outcome = { ok: true; version?: string } | ({ ok: false } & Failure);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createEngineSupervisor(deps: EngineSupervisorDeps): EngineSupervisor {
  const log = deps.log ?? silentLog;
  const sleep = deps.sleep ?? delay;
  const now = deps.now ?? (() => performance.now());
  const bootTimeoutMs = deps.bootTimeoutMs ?? 60_000;
  const healthPollMs = deps.healthPollMs ?? 300;
  const retryDelays = deps.retryDelaysMs ?? [1_000, 3_000, 10_000];
  const stableUptimeMs = deps.stableUptimeMs ?? 60_000;
  const stopTimeoutMs = deps.stopTimeoutMs ?? 8_000;
  const probeCount = deps.probeCount ?? 3;
  const probeGapMs = deps.probeGapMs ?? 2_000;
  const listeners = new Set<(s: EngineState) => void>();

  let current: EngineState = { kind: "idle" };
  let child: EngineChild | undefined;
  let childExited: Promise<void> | undefined;
  let readySince: number | undefined;
  let stopping = false;
  let generation = 0;
  let starting: { gen: number; promise: Promise<EngineState> } | undefined;

  const set = (s: EngineState) => {
    current = s;
    for (const l of listeners) {
      try {
        l(s);
      } catch (err) {
        log.error("engine state listener failed", err);
      }
    }
  };

  /** Forks one child and waits until it answers on /health, exits, or the boot timeout passes. */
  const launch = (gen: number): Promise<Outcome> =>
    new Promise<Outcome>((resolve) => {
      let failure: Failure | undefined;
      let settled = false;
      const deadline = now() + bootTimeoutMs;
      let proc: EngineChild;
      try {
        proc = deps.fork();
      } catch (err) {
        resolve({ ok: false, detail: `cannot fork engine: ${errorText(err)}` });
        return;
      }
      child = proc;
      let markExited: () => void = () => {};
      childExited = new Promise<void>((r) => (markExited = r));
      let became = false;
      const finish = (o: Outcome) => {
        if (settled) return;
        settled = true;
        became = o.ok;
        resolve(o);
      };
      proc.on("message", (m) => {
        if (!isHostMessage(m)) return;
        if (m.type === "engine.failed") {
          failure = { detail: m.error, ...(m.reason ? { reason: m.reason } : {}), ...(m.port !== undefined ? { port: m.port } : {}) };
        }
        if (m.type === "engine.started") log.info(`engine started at ${m.url}`);
      });
      proc.on("exit", (code) => {
        markExited();
        if (child === proc) child = undefined;
        const f: Failure = failure ?? { detail: `engine exited with code ${code}` };
        if (!settled) return finish({ ok: false, ...f });
        if (became) onExitAfterReady(gen, code, f.detail);
      });
      void (async () => {
        while (!settled) {
          const h = await deps.client.health(Math.min(2_000, bootTimeoutMs));
          if (settled) return;
          if (h) return finish(h.version ? { ok: true, version: h.version } : { ok: true });
          if (now() >= deadline) {
            proc.kill();
            return finish({ ok: false, ...(failure ?? { detail: `no answer from ${deps.client.baseUrl} within ${Math.round(bootTimeoutMs / 1000)}s` }) });
          }
          await sleep(healthPollMs);
        }
      })();
    });

  const onExitAfterReady = (gen: number, code: number, detail: string) => {
    if (gen !== generation || stopping) return;
    const wasStable = readySince !== undefined && now() - readySince >= stableUptimeMs;
    readySince = undefined;
    log.warn(`engine exited after start (code ${code}): ${detail}`);
    void track(gen, run(gen, wasStable ? 0 : 1, detail));
  };

  /** One start sequence per generation: start() joins it, stop()/kill() end it by moving to the next generation. */
  const track = (gen: number, p: Promise<EngineState>): Promise<EngineState> => {
    const promise = p.finally(() => {
      if (starting?.gen === gen) starting = undefined;
    });
    starting = { gen, promise };
    return promise;
  };

  const attach = async (gen: number, waitMs: number): Promise<EngineState | undefined> => {
    if (deps.attachExisting === false) return undefined;
    const stale = () => gen !== generation || stopping;
    const until = now() + waitMs;
    let h = await deps.client.health();
    while (!h && now() < until && !stale()) {
      await sleep(Math.max(healthPollMs, 500));
      h = await deps.client.health();
    }
    if (!h || stale()) return undefined;
    const s: EngineState = h.version ? { kind: "running", mode: "external", version: h.version } : { kind: "running", mode: "external" };
    log.info(`attached to running engine at ${deps.client.baseUrl}`);
    set(s);
    return s;
  };

  /** Start attempts from `attempt` on, with backoff, until one is ready or the budget is spent. */
  const run = async (gen: number, attempt: number, lastDetail?: string): Promise<EngineState> => {
    let n = attempt;
    let last: Failure | undefined = lastDetail === undefined ? undefined : { detail: lastDetail };
    for (;;) {
      if (gen !== generation || stopping) return current;
      if (n > 0) {
        const wait = retryDelays[n - 1];
        if (wait === undefined) {
          const failed: EngineState = { kind: "failed", ...(last ?? { detail: "engine did not start" }) };
          log.error(`engine start given up: ${failed.detail}`);
          set(failed);
          return failed;
        }
        set({ kind: "restarting", attempt: n, delayMs: wait, detail: last?.detail ?? "" });
        await sleep(wait);
        if (gen !== generation || stopping) return current;
      }
      if (n === 0) set({ kind: "starting", attempt: 0 });
      const attached = await attach(gen, n === 0 ? (deps.externalWaitMs?.() ?? 0) : 0);
      if (gen !== generation || stopping) return current;
      if (attached) return attached;
      set({ kind: "starting", attempt: n });
      const outcome = await launch(gen);
      if (gen !== generation || stopping) return current;
      if (outcome.ok) {
        readySince = now();
        const s: EngineState = { kind: "running", mode: "own", ...(outcome.version ? { version: outcome.version } : {}), ...(child?.pid !== undefined ? { pid: child.pid } : {}) };
        set(s);
        return s;
      }
      log.warn(`engine start attempt ${n + 1} failed: ${outcome.detail}`);
      last = { detail: outcome.detail, ...(outcome.reason ? { reason: outcome.reason } : {}), ...(outcome.port !== undefined ? { port: outcome.port } : {}) };
      n++;
    }
  };

  const stopChild = async () => {
    const proc = child;
    if (!proc) return;
    const exited = childExited ?? Promise.resolve();
    if (deps.requestShutdown) {
      const accepted = await deps.requestShutdown().catch(() => false);
      if (!accepted) log.warn("engine did not accept POST /system/shutdown; stopping it through its host");
    }
    try {
      proc.postMessage({ type: "engine.stop" });
    } catch {
      // the child is already gone; kill below is a no-op then
    }
    const timedOut = await Promise.race([exited.then(() => false), sleep(stopTimeoutMs).then(() => true)]);
    if (timedOut) {
      log.warn("engine did not stop in time; killing it");
      proc.kill();
      await Promise.race([exited, sleep(2_000)]);
    }
  };

  const api: EngineSupervisor = {
    start() {
      if (starting && starting.gen === generation && !stopping) return starting.promise;
      if (current.kind === "running") return Promise.resolve(current);
      stopping = false;
      const gen = ++generation;
      return track(gen, run(gen, 0));
    },
    async restart() {
      await api.stop();
      return api.start();
    },
    async stop(detail) {
      stopping = true;
      generation++;
      readySince = undefined;
      await stopChild();
      set(detail ? { kind: "stopped", detail } : { kind: "stopped" });
    },
    kill(detail) {
      const proc = child;
      if (!proc) return false;
      stopping = true;
      generation++;
      readySince = undefined;
      proc.kill();
      set({ kind: "stopped", detail });
      return true;
    },
    async recheck() {
      if (current.kind === "running" && current.mode === "own") {
        const proc = child;
        const exited = childExited;
        if (!proc || !exited) return current;
        for (let i = 0; i < probeCount; i++) {
          if (i > 0) await sleep(probeGapMs);
          if (child !== proc || current.kind !== "running" || stopping) return current;
          if (await deps.client.health()) return current;
        }
        if (child !== proc || current.kind !== "running" || stopping) return current;
        log.warn(`own engine stopped answering ${deps.client.baseUrl}; ending its process`);
        try {
          proc.postMessage({ type: "engine.stop" });
        } catch {
          // already gone
        }
        const gone = await Promise.race([exited.then(() => true), sleep(stopTimeoutMs).then(() => false)]);
        if (!gone) proc.kill();
        return current;
      }
      if (await deps.client.health()) return current;
      log.warn("external engine stopped answering");
      set({ kind: "stopped", detail: "engine not reachable" });
      return api.start();
    },
    state: () => current,
    owns: () => child !== undefined,
    onState(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return api;
}
