import { Cron } from "croner";
import { ServiceError, type Routine, type Trigger } from "@teambot/contracts";
import { assertWatchableUrl } from "./net.ts";

export type TimeTrigger = Extract<Trigger, { kind: "cron" | "interval" | "once" | "goal-check" }>;

export const isTimeTrigger = (t: Trigger): t is TimeTrigger =>
  t.kind === "cron" || t.kind === "interval" || t.kind === "once" || t.kind === "goal-check";

export const isPollTrigger = (t: Trigger): boolean => t.kind === "feed" || t.kind === "page-change" || t.kind === "email";

/** Yields schedule slots strictly after a given instant. */
export interface SlotSource {
  next(after: Date): Date | null;
}

export interface ScheduleContext {
  /** Cron + zone for a goal-check trigger. */
  goalCron(goalId: string): { expr: string; tz: string };
  /** First slot of an interval series; later slots are anchor + k * period. */
  anchor?: Date;
}

const DEFAULT_TZ = "Europe/Amsterdam";

/** Routines use 5-field cron (or @nicknames); second-level schedules are refused. */
export function cronFor(expr: string, tz: string): Cron {
  return new Cron(expr, { timezone: tz || DEFAULT_TZ, paused: true, mode: "5-part" });
}

/** Throws ServiceError 400 for a trigger that can never work (bad cron or zone, bad date, empty path, unsafe url). */
export function validateTrigger(t: Trigger): void {
  const invalid = (message: string) => new ServiceError("invalid-trigger", 400, message);
  if (t.kind === "cron") {
    try {
      cronFor(t.expr, t.tz).nextRun();
    } catch (err) {
      throw invalid(`invalid cron "${t.expr}" (${t.tz}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (t.kind === "once" && Number.isNaN(Date.parse(t.at))) throw invalid(`invalid once.at: ${t.at}`);
  if (t.kind === "webhook" && normalizeWebhookPath(t.path) === "") throw invalid("webhook path is empty");
  if (t.kind === "feed" || t.kind === "page-change") assertWatchableUrl(t.url);
}

export function slotSource(t: TimeTrigger, ctx: ScheduleContext): SlotSource {
  switch (t.kind) {
    case "cron": {
      const c = cronFor(t.expr, t.tz);
      return { next: (after) => c.nextRun(after) };
    }
    case "goal-check": {
      const { expr, tz } = ctx.goalCron(t.goalId);
      const c = cronFor(expr, tz);
      return { next: (after) => c.nextRun(after) };
    }
    case "interval": {
      const period = t.everyMinutes * 60_000;
      const anchor = ctx.anchor?.getTime();
      return {
        next: (after) => {
          if (anchor === undefined) return new Date(after.getTime() + period);
          if (anchor > after.getTime()) return new Date(anchor);
          const k = Math.floor((after.getTime() - anchor) / period) + 1;
          return new Date(anchor + k * period);
        },
      };
    }
    case "once": {
      const at = Date.parse(t.at);
      return { next: (after) => (at > after.getTime() ? new Date(at) : null) };
    }
  }
}

/** Slots from `first` (inclusive) up to `until` (inclusive), at most `cap`. `capped` tells whether more exist. */
export function slotsUntil(src: SlotSource, first: Date, until: Date, cap: number): { slots: Date[]; capped: boolean } {
  const slots: Date[] = [];
  let cursor: Date | null = first;
  while (cursor && cursor.getTime() <= until.getTime()) {
    if (slots.length >= cap) return { slots, capped: true };
    slots.push(cursor);
    cursor = src.next(cursor);
  }
  return { slots, capped: false };
}

export function normalizeWebhookPath(path: string): string {
  return path.trim().replace(/^\/+|\/+$/g, "");
}

export function routineSlotSource(r: Routine, goalCron: ScheduleContext["goalCron"]): SlotSource | null {
  if (!isTimeTrigger(r.trigger)) return null;
  const anchor = r.trigger.kind === "interval" && r.nextRunAt ? new Date(r.nextRunAt) : undefined;
  return slotSource(r.trigger, anchor ? { goalCron, anchor } : { goalCron });
}
