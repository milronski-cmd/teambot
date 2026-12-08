/** Quiet hours as "HH:MM-HH:MM" in local time (Settings.notifications.quietHours); may wrap midnight. */
export interface QuietHours {
  startMin: number;
  endMin: number;
}

export function parseQuietHours(raw: string | undefined): QuietHours | undefined {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(raw ?? "");
  if (!m) return undefined;
  const [h1, m1, h2, m2] = [m[1], m[2], m[3], m[4]].map(Number) as [number, number, number, number];
  if (h1 > 23 || h2 > 23 || m1 > 59 || m2 > 59) return undefined;
  const q = { startMin: h1 * 60 + m1, endMin: h2 * 60 + m2 };
  return q.startMin === q.endMin ? undefined : q;
}

/** Minutes since local midnight in `timeZone` (default: the PC's zone). */
export function minuteOfDay(d: Date, timeZone?: string): number {
  if (!timeZone) return d.getHours() * 60 + d.getMinutes();
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

export function inQuietHours(q: QuietHours | undefined, d: Date, timeZone?: string): boolean {
  if (!q) return false;
  const m = minuteOfDay(d, timeZone);
  return q.startMin < q.endMin ? m >= q.startMin && m < q.endMin : m >= q.startMin || m < q.endMin;
}

/** The moment the current quiet period ends (only meaningful while inQuietHours). */
export function quietEnd(q: QuietHours, d: Date, timeZone?: string): Date {
  const m = minuteOfDay(d, timeZone);
  const minutes = (q.endMin - m + 1440) % 1440 || 1440;
  const start = new Date(d.getTime());
  start.setSeconds(0, 0);
  return new Date(start.getTime() + minutes * 60_000);
}
