import type { HostControl } from "@teambot/contracts";
import { KeyedMutex, sleep } from "../util/sync.ts";

export interface HostControllerOptions {
  /** Milliseconds since the user's last input; undefined = unknown (treated as not idle). */
  userIdleMs: () => Promise<number | undefined>;
  /** Why mouse and keyboard may not be taken at all right now (no desktop presence, locked PC); undefined = may. */
  inputBlocked?: () => string | undefined;
  /** The user must have been idle this long before an agent takes mouse and keyboard. */
  requiredIdleMs: number;
  pollMs: number;
  /** An agent's hold on the host lapses after this long without host actions. */
  holdMs: number;
  /** Give up waiting for the user to be idle after this long. */
  maxWaitMs: number;
  /** Input from the user this long after the agent's own last input counts as the user taking over. */
  ownInputGraceMs?: number;
  stopMs?: number;
  now?: () => number;
  /** Called with the new state on every change (holder, phase, queue, stop); never twice for the same state. */
  onChange?: (s: HostControl) => void;
}

const HOST = "host";

/**
 * The user's own screen: one agent at a time at mouse and keyboard (the rest queue), and only
 * while the user is away or has said "go ahead". Reading the screen needs the hold but no idle user.
 */
export class HostController {
  private o: HostControllerOptions;
  private mutex = new KeyedMutex();
  private phase: "in-use" | "waiting-for-idle" = "in-use";
  private since: number | undefined;
  private lastAgentInputAt = 0;
  private allowUntil = 0;
  private stoppedUntil = 0;
  private holdTimer: ReturnType<typeof setTimeout> | undefined;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  /** Host actions of the holder still running; the hold only starts to lapse when none are. */
  private running = 0;
  private aborts = new Map<string, AbortController>();
  private published = "";

  constructor(o: HostControllerOptions) {
    this.o = o;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  state(): HostControl {
    const holder = this.mutex.holder(HOST);
    const s: HostControl = holder
      ? { agentId: holder, state: this.phase, queue: this.mutex.waiting(HOST) }
      : { state: "free", queue: this.mutex.waiting(HOST) };
    if (holder && this.since !== undefined) s.since = new Date(this.since).toISOString();
    if (this.stoppedUntil > this.now()) s.stoppedUntil = new Date(this.stoppedUntil).toISOString();
    return s;
  }

  private changed(): void {
    const s = this.state();
    const key = JSON.stringify(s);
    if (key === this.published) return;
    this.published = key;
    this.o.onChange?.(s);
  }

  /** The user said "take over now" (or lifted an emergency stop) for this long. */
  allowNow(ms = 10 * 60_000): HostControl {
    this.allowUntil = this.now() + ms;
    this.stoppedUntil = 0;
    this.clearStopTimer();
    this.changed();
    return this.state();
  }

  private async userIsAway(): Promise<boolean> {
    if (this.allowUntil > this.now()) return true;
    const idle = await this.o.userIdleMs();
    if (idle === undefined) return false;
    const lastUserInput = this.now() - idle;
    const grace = this.o.ownInputGraceMs ?? 1500;
    // The agent's own input also resets the system idle timer; only input after it is the user's.
    if (this.lastAgentInputAt > 0 && lastUserInput <= this.lastAgentInputAt + grace) return true;
    return idle >= this.o.requiredIdleMs;
  }

  private stopped(): Error | undefined {
    return this.stoppedUntil > this.now() ? new Error("host control was stopped by the user") : undefined;
  }

  /**
   * Waits for (and takes) the host for `agentId`. With `input`, also waits until the user is away.
   * Throws when stopped, aborted, input is blocked, or the user stays active longer than maxWaitMs.
   */
  async acquire(agentId: string, opts: { input: boolean; signal?: AbortSignal }): Promise<AbortSignal> {
    const halted = this.stopped();
    if (halted) throw halted;
    if (opts.input) {
      const why = this.o.inputBlocked?.();
      if (why) throw new Error(why);
    }
    const ac = this.aborts.get(agentId) ?? new AbortController();
    this.aborts.set(agentId, ac);
    const signal = opts.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
    if (this.mutex.holder(HOST) !== agentId) {
      const locked = this.mutex.lock(HOST, agentId, signal);
      if (this.mutex.holder(HOST) !== agentId) this.changed();
      try {
        await locked;
      } catch (err) {
        if (this.mutex.holder(HOST) !== agentId) this.aborts.delete(agentId);
        this.changed();
        throw err;
      }
      this.since = this.now();
      this.lastAgentInputAt = 0;
      this.phase = "in-use";
      this.running = 0;
    }
    this.clearHold();
    this.running++;
    if (opts.input) {
      const until = this.now() + this.o.maxWaitMs;
      try {
        for (;;) {
          const halt = this.stopped();
          if (halt) throw halt;
          const why = this.o.inputBlocked?.();
          if (why) throw new Error(why);
          if (await this.userIsAway()) break;
          if (this.phase !== "waiting-for-idle") {
            this.phase = "waiting-for-idle";
            this.changed();
          }
          if (this.now() >= until) throw new Error("the user stayed active at the computer; try again later");
          await sleep(this.o.pollMs, signal);
        }
      } catch (err) {
        this.release(agentId);
        throw err;
      }
    }
    this.phase = "in-use";
    this.changed();
    return signal;
  }

  /** Call after each host action. */
  done(agentId: string, tookInput: boolean): void {
    if (this.mutex.holder(HOST) !== agentId) return;
    if (tookInput) this.lastAgentInputAt = this.now();
    this.running = Math.max(0, this.running - 1);
    this.clearHold();
    if (this.running > 0) return;
    this.holdTimer = setTimeout(() => this.release(agentId), this.o.holdMs);
    this.holdTimer.unref?.();
  }

  private clearHold(): void {
    if (this.holdTimer) clearTimeout(this.holdTimer);
    this.holdTimer = undefined;
  }

  private clearStopTimer(): void {
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = undefined;
  }

  release(agentId: string): void {
    if (this.mutex.holder(HOST) !== agentId) {
      this.aborts.delete(agentId);
      return;
    }
    this.aborts.delete(agentId);
    this.clearHold();
    this.mutex.unlock(HOST, agentId);
    this.running = 0;
    const next = this.mutex.holder(HOST);
    this.since = next ? this.now() : undefined;
    this.lastAgentInputAt = 0;
    this.phase = "in-use";
    this.changed();
  }

  /** Emergency stop: aborts every agent's host work and blocks host input for a while. */
  stop(): HostControl {
    const ms = this.o.stopMs ?? 30 * 60_000;
    this.stoppedUntil = this.now() + ms;
    this.allowUntil = 0;
    for (const [, ac] of this.aborts) ac.abort(new Error("host control was stopped by the user"));
    this.aborts.clear();
    const holder = this.mutex.holder(HOST);
    if (holder) this.mutex.unlock(HOST, holder);
    this.clearHold();
    this.running = 0;
    this.since = undefined;
    this.clearStopTimer();
    // The block lapses by itself; tell watchers when it does.
    this.stopTimer = setTimeout(() => {
      this.stopTimer = undefined;
      this.changed();
    }, ms + 10);
    this.stopTimer.unref?.();
    this.changed();
    return this.state();
  }

  /** Shutdown: ends every agent's host work and frees the PC, without the emergency-stop block. */
  dispose(): void {
    for (const [, ac] of this.aborts) ac.abort(new Error("TeamBot is shutting down"));
    this.aborts.clear();
    const holder = this.mutex.holder(HOST);
    if (holder) this.mutex.unlock(HOST, holder);
    this.clearHold();
    this.clearStopTimer();
    this.running = 0;
    this.since = undefined;
    this.changed();
  }
}
