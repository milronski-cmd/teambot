import type { Presence } from "@teambot/contracts";

/** A presence report older than this means the desktop shell (indicator + stop hotkey) is not up. */
export const PRESENCE_MAX_AGE_MS = 90_000;

/**
 * The desktop shell's presence reports (POST /presence, at least every 60 s): the user-idle signal and the proof
 * that the "agent is operating your PC" indicator and the stop hotkey are up.
 */
export class PresenceTracker {
  private last: { idleMs: number; locked: boolean; at: number } | undefined;
  private now: () => number;
  private maxAgeMs: number;

  constructor(o: { now: () => number; maxAgeMs?: number }) {
    this.now = o.now;
    this.maxAgeMs = o.maxAgeMs ?? PRESENCE_MAX_AGE_MS;
  }

  report(p: Pick<Presence, "idleSeconds" | "locked">): void {
    this.last = { idleMs: Math.max(0, p.idleSeconds) * 1000, locked: p.locked, at: this.now() };
  }

  fresh(): boolean {
    return this.last !== undefined && this.now() - this.last.at <= this.maxAgeMs;
  }

  /** Time since the last input the shell saw, counted on from its report; undefined without a fresh report. */
  idleMs(): number | undefined {
    if (!this.last || !this.fresh()) return undefined;
    return this.last.idleMs + Math.max(0, this.now() - this.last.at);
  }

  /** Why an agent may not take mouse and keyboard now; undefined when it may (as far as presence goes). */
  blockedReason(): string | undefined {
    if (!this.fresh()) {
      return `host input needs the TeamBot desktop app running (it shows that an agent operates the PC and has the stop hotkey); it has not reported in the last ${Math.round(this.maxAgeMs / 1000)} seconds`;
    }
    if (this.last?.locked) return "the PC is locked: an agent cannot operate a locked screen; try again when the user has unlocked it";
    return undefined;
  }
}
