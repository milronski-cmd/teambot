import { systemClock, type Clock } from "@teambot/contracts";

/**
 * The clock the services of one scenario get. It follows the run's base clock, except while a step runs with `at`:
 * then it starts at that time and keeps moving forward from there, so a backdated step still has ordered timestamps.
 */
export class ScenarioClock {
  private readonly base: Clock;
  private offsetMs = 0;
  readonly now: Clock;

  constructor(base: Clock = systemClock) {
    this.base = base;
    this.now = () => new Date(this.base().getTime() + this.offsetMs);
  }

  /** Runs work with the clock moved to `iso`; the clock is back on the base clock afterwards, also on failure. */
  async at<T>(iso: string, work: () => Promise<T>): Promise<T> {
    const target = Date.parse(iso);
    if (!Number.isFinite(target)) throw new Error(`invalid step time "${iso}"`);
    this.offsetMs = target - this.base().getTime();
    try {
      return await work();
    } finally {
      this.offsetMs = 0;
    }
  }
}
