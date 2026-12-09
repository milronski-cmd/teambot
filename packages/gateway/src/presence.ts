// Adapted from TeamBot 4 server/modules/mobile/presence.ts (Apache-2.0, Copyright TeamBot contributors).
import type { Presence, Where } from "@teambot/contracts";

/**
 * Is the user at the computer? The desktop shell reports (POST /presence) how long keyboard and mouse have been
 * still (Electron powerMonitor.getSystemIdleTime) and whether the screen is locked. Only "at the pc / away" is
 * derived; nothing about what the user does.
 */

/** Reading a long answer or thinking for a minute is still "at the pc". */
export const AWAY_AFTER_S = 180;
/** A report older than this means no desktop shell is reporting (closed, hung or the PC sleeps). */
export const STALE_MS = 90_000;

type Report = Pick<Presence, "idleSeconds" | "locked">;

interface Facts extends Report {
  at: number;
}

export function whereIs(f: Facts | undefined, nowMs: number): Where {
  if (!f || !Number.isFinite(f.at) || nowMs - f.at > STALE_MS) return "unknown";
  if (f.locked) return "away";
  const idle = f.idleSeconds + Math.max(0, (nowMs - f.at) / 1000);
  return idle >= AWAY_AFTER_S ? "away" : "pc";
}

export class PresenceTracker {
  private facts: Facts | undefined;
  private listeners: (() => void)[] = [];
  private readonly clock: () => number;

  constructor(clock: () => number) {
    this.clock = clock;
  }

  report(r: Report): Where {
    const before = this.where();
    const idle = Number(r.idleSeconds);
    this.facts = { idleSeconds: Number.isFinite(idle) && idle >= 0 ? Math.min(idle, 7 * 86_400) : 0, locked: r.locked === true, at: this.clock() };
    const after = this.where();
    if (after === "away" && before !== "away") for (const cb of this.listeners) cb();
    return after;
  }

  where(): Where {
    return whereIs(this.facts, this.clock());
  }

  /** Called when the user goes from "at the pc" (or unknown) to "away". */
  onAway(cb: () => void): void {
    this.listeners.push(cb);
  }
}
