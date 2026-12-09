import type { Presence, Where } from "@teambot/contracts";
import { errorText, silentLog, type Log } from "./log.ts";

/** Host input tools refuse to run without a report from the last 90 s; every 30 s leaves room for two misses. */
export const PRESENCE_INTERVAL_MS = 30_000;

export interface PresenceProbes {
  /** Seconds since the last keyboard or mouse input (Electron powerMonitor.getSystemIdleTime). */
  idleSeconds(): number;
  /** The session is locked right now (powerMonitor.getSystemIdleState(...) === "locked"). */
  isLocked(): boolean;
}

export interface PresenceReporterDeps extends PresenceProbes {
  /** POST /api/v1/presence (client.presence). */
  report: (p: Presence) => Promise<Where>;
  intervalMs?: number;
  log?: Log;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface PresenceReporter {
  /** Reports now and then every interval, while the engine runs. */
  start(): void;
  stop(): void;
  /** powerMonitor lock-screen / unlock-screen: reported at once, not at the next tick. */
  setLocked(locked: boolean): void;
  /** Back from sleep, or anything else that should not wait for the next tick. */
  nudge(): void;
  running(): boolean;
}

/**
 * The shell's presence report: the Notifier decides pc vs phone with it, and the computer package treats it as the
 * user-idle signal and as proof that the indicator and stop hotkey are up (no report, no host input tools).
 */
export function createPresenceReporter(deps: PresenceReporterDeps): PresenceReporter {
  const log = deps.log ?? silentLog;
  const intervalMs = deps.intervalMs ?? PRESENCE_INTERVAL_MS;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref());
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let active = false;
  let timer: unknown;
  let lockedByEvent: boolean | undefined;
  let inFlight = false;
  let again = false;
  let lastWhere: Where | undefined;
  let lastError: string | undefined;

  const snapshot = (): Presence => {
    let idle = 0;
    let locked = lockedByEvent ?? false;
    try {
      idle = Math.max(0, Math.floor(deps.idleSeconds()));
    } catch {
      idle = 0;
    }
    try {
      locked = deps.isLocked() || locked;
    } catch {
      // keep what the lock events said
    }
    return { idleSeconds: idle, locked, shell: "desktop" };
  };

  const send = async () => {
    if (!active) return;
    if (inFlight) {
      again = true;
      return;
    }
    inFlight = true;
    try {
      const where = await deps.report(snapshot());
      lastError = undefined;
      if (where !== lastWhere) log.info(`presence: ${where}`);
      lastWhere = where;
    } catch (err) {
      const text = errorText(err);
      if (text !== lastError) log.warn(`presence report failed: ${text}`);
      lastError = text;
    } finally {
      inFlight = false;
    }
    if (again) {
      again = false;
      await send();
    }
  };

  const schedule = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = active ? setTimer(tick, intervalMs) : undefined;
  };

  function tick() {
    timer = undefined;
    void send();
    schedule();
  }

  return {
    start() {
      if (active) return;
      active = true;
      void send();
      schedule();
    },
    stop() {
      active = false;
      again = false;
      lastWhere = undefined;
      schedule();
    },
    setLocked(locked) {
      lockedByEvent = locked;
      void send();
      schedule();
    },
    nudge() {
      void send();
      schedule();
    },
    running: () => active,
  };
}
