import type { WireEvent } from "../src/index.ts";
import { createTranslator, type Translate } from "../src/index.ts";

let seq = 0;
export function ev(type: string, data: unknown, extra: Partial<WireEvent> = {}): WireEvent {
  seq++;
  return { id: `evt_${seq}`, seq, type, at: new Date(0).toISOString(), data, ...extra };
}

export const toolCall = (agentId: string, toolId: string, runId = "run_1") =>
  ev("run.tool.call", { id: `call_${seq}`, runId, agentId, toolId, input: {}, at: "2026-12-09T10:00:00.000Z" }, { agentId, runId });

export const nl: Translate = createTranslator({ locale: "nl" });
export const en: Translate = createTranslator({ locale: "en" });

/** Manual timers for deps that take setTimer/clearTimer/now. */
export function manualClock(start = 0) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && timers.has(id)) {
          timers.delete(id);
          t.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}
