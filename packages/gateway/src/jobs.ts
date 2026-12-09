import type { JobHandler, Locale, RoutineResult } from "@teambot/contracts";
import { translator } from "./i18n.ts";
import type { TeamBotNotifier } from "./types.ts";

/**
 * Handler for the system job JOB_KIND.summaryFlush ("notifier.summary"), which the composition root registers with
 * its daily system routine. Sends the daily summary (nothing when there is nothing to say) and prunes old gateway
 * rows. The result is a RoutineResult: `nothing` when no summary went out.
 */
export function createSummaryJob(notifier: Pick<TeamBotNotifier, "flushSummary">, opts: { locale?: () => Locale } = {}): JobHandler {
  const t = translator(opts.locale ?? (() => "en"));
  return async (): Promise<RoutineResult> => {
    const { count } = await notifier.flushSummary();
    return count ? { nothing: false, important: false, needsYou: false, summary: t("summary.sent", { count }) } : { nothing: true, important: false, needsYou: false };
  };
}
