import { z } from "zod";
import type { WireEvent } from "./engine/events.ts";
import type { Translate } from "./i18n.ts";

/** Mirrors the "notification" event data in contracts/events.ts. */
const NotificationData = z.object({
  title: z.string(),
  body: z.string(),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  reason: z.enum(["needs-you", "important-change", "summary", "info"]),
  link: z.string().optional(),
});
export type NotificationData = z.infer<typeof NotificationData>;

export interface DesktopNotice {
  title: string;
  body: string;
  urgent: boolean;
  /** Dashboard path or URL to open on click. */
  link?: string;
}

export interface NeedsYouNotifierDeps {
  show: (n: DesktopNotice) => void;
  t: Translate;
  /** The dashboard is in front: it shows the item itself, no toast needed. */
  isDashboardFocused?: () => boolean;
  /** At most this many toasts per window; the rest collapse into one summary toast. */
  maxPerWindow?: number;
  windowMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

export interface NeedsYouNotifier {
  handle(e: WireEvent): void;
  /** Whether a notification would be shown natively (needs-you, or an important change of high priority). */
  wants(n: NotificationData): boolean;
}

export const NOTIFICATION_EVENT_TYPES = ["notification"] as const;

/**
 * "Stil tenzij nuttig": only needs-you and high/urgent important changes become a Windows toast; summaries and
 * info stay in the dashboard. A burst never becomes a stream of toasts.
 */
export function createNeedsYouNotifier(deps: NeedsYouNotifierDeps): NeedsYouNotifier {
  const maxPerWindow = deps.maxPerWindow ?? 3;
  const windowMs = deps.windowMs ?? 60_000;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const seen = new Set<string>();
  let shownAt: number[] = [];
  let held = 0;
  let summaryPending = false;

  const wants = (n: NotificationData) =>
    n.reason === "needs-you" || (n.reason === "important-change" && (n.priority === "high" || n.priority === "urgent"));

  const flushSummary = () => {
    summaryPending = false;
    if (held === 0) return;
    const count = held;
    held = 0;
    shownAt.push(now());
    deps.show({ title: deps.t("notify.burst.title"), body: deps.t("notify.burst.body", { count }), urgent: false });
  };

  return {
    wants,
    handle(e) {
      if (e.type !== "notification" || seen.has(e.id)) return;
      seen.add(e.id);
      if (seen.size > 500) seen.delete(seen.values().next().value as string);
      const parsed = NotificationData.safeParse(e.data);
      if (!parsed.success || !wants(parsed.data)) return;
      const n = parsed.data;
      const urgent = n.priority === "urgent";
      if (!urgent && deps.isDashboardFocused?.()) return;
      const t = now();
      shownAt = shownAt.filter((at) => t - at < windowMs);
      if (!urgent && shownAt.length >= maxPerWindow) {
        held++;
        if (!summaryPending) {
          summaryPending = true;
          const oldest = shownAt[0] ?? t;
          setTimer(flushSummary, Math.max(1_000, oldest + windowMs - t));
        }
        return;
      }
      shownAt.push(t);
      deps.show({ title: n.title, body: n.body, urgent, ...(n.link ? { link: n.link } : {}) });
    },
  };
}
