/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week) with *, lists, ranges and steps, evaluated in
 * the browser's local time. Enough to draw the routines calendar and describe common schedules; the engine's
 * scheduler stays the source of truth for when routines really fire.
 */
export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

function field(text: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1 || range === undefined) return null;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else if (range.includes("-")) {
      const [a, b] = range.split("-").map(Number);
      if (a === undefined || b === undefined) return null;
      lo = a;
      hi = b;
    } else {
      lo = Number(range);
      hi = stepText === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): CronSpec | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [mi, h, dom, mo, dow] = parts as [string, string, string, string, string];
  const minute = field(mi, 0, 59);
  const hour = field(h, 0, 23);
  const domSet = field(dom, 1, 31);
  const month = field(mo, 1, 12);
  const dowSet = field(dow, 0, 7);
  if (dowSet?.delete(7)) dowSet.add(0);
  if (!minute || !hour || !domSet || !month || !dowSet) return null;
  return { minute, hour, dom: domSet, month, dow: dowSet, domAny: dom === "*", dowAny: dow === "*" };
}

function dayMatches(s: CronSpec, d: Date): boolean {
  if (!s.month.has(d.getMonth() + 1)) return false;
  const domOk = s.dom.has(d.getDate());
  const dowOk = s.dow.has(d.getDay());
  if (s.domAny && s.dowAny) return true;
  if (s.domAny) return dowOk;
  if (s.dowAny) return domOk;
  return domOk || dowOk;
}

/** Fire times in [from, to), at most `limit`. */
export function cronTimes(expr: string, from: Date, to: Date, limit = 500): Date[] {
  const s = parseCron(expr);
  if (!s) return [];
  const out: Date[] = [];
  const hours = [...s.hour].sort((a, b) => a - b);
  const minutes = [...s.minute].sort((a, b) => a - b);
  const day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  while (day < to && out.length < limit) {
    if (dayMatches(s, day)) {
      for (const h of hours) {
        for (const m of minutes) {
          const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
          if (at >= from && at < to) out.push(at);
          if (out.length >= limit) return out;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return out;
}

export type CronDescription =
  | { kind: "daily"; times: string[] }
  | { kind: "weekdays"; times: string[] }
  | { kind: "weekly"; days: number[]; times: string[] }
  | { kind: "every-minutes"; minutes: number }
  | { kind: "every-hours"; hours: number }
  | { kind: "hourly"; minute: number }
  | { kind: "custom" };

const pad = (n: number) => String(n).padStart(2, "0");

/** Recognises the common shapes so the UI can say "elke werkdag 09:00" instead of a cron string. */
export function describeCron(expr: string): CronDescription {
  const s = parseCron(expr);
  if (!s) return { kind: "custom" };
  const parts = expr.trim().split(/\s+/);
  const [mi, h, dom, mo] = parts as [string, string, string, string, string];
  if (dom !== "*" || mo !== "*") return { kind: "custom" };
  const stepMin = /^\*\/(\d+)$/.exec(mi);
  if (stepMin && h === "*" && s.dowAny) return { kind: "every-minutes", minutes: Number(stepMin[1]) };
  const stepHour = /^\*\/(\d+)$/.exec(h);
  if ((h === "*" || stepHour?.[1] === "1") && /^\d+$/.test(mi) && s.dowAny) return { kind: "hourly", minute: Number(mi) };
  if (stepHour && /^\d+$/.test(mi) && s.dowAny) return { kind: "every-hours", hours: Number(stepHour[1]) };
  if (!/^[\d,]+$/.test(mi) || !/^[\d,]+$/.test(h)) return { kind: "custom" };
  const times: string[] = [];
  for (const hh of [...s.hour].sort((a, b) => a - b)) for (const mm of [...s.minute].sort((a, b) => a - b)) times.push(`${pad(hh)}:${pad(mm)}`);
  if (times.length > 6) return { kind: "custom" };
  if (s.dowAny) return { kind: "daily", times };
  const days = [...s.dow].sort((a, b) => a - b);
  if (days.join() === "1,2,3,4,5") return { kind: "weekdays", times };
  return { kind: "weekly", days, times };
}
