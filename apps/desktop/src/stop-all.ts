import { errorText, silentLog, type Log } from "./log.ts";
import type { EngineClient, StopAllResult } from "./engine/client.ts";
import type { EngineSupervisor } from "./engine/supervisor.ts";
import type { DesktopNotice } from "./notifications.ts";
import type { Translate } from "./i18n.ts";

export type StopAllOutcome =
  | { kind: "stopped"; result: StopAllResult }
  | { kind: "killed"; detail: string }
  | { kind: "failed"; detail: string };

export interface StopAllDeps {
  client: Pick<EngineClient, "stopAll">;
  supervisor: Pick<EngineSupervisor, "kill" | "owns">;
  notify: (n: DesktopNotice) => void;
  t: Translate;
  /** Clears the PC-control indicator once the engine confirmed. */
  onStopped?: () => void;
  log?: Log;
  timeoutMs?: number;
}

/**
 * The kill switch behind the hotkey, the tray item and the indicator's Stop button: POST /api/v1/stop-all, and
 * when the engine does not answer in time and runs under this shell, end the engine process (without restart,
 * so durable jobs do not resume on their own).
 */
export function createStopAll(deps: StopAllDeps): () => Promise<StopAllOutcome> {
  const log = deps.log ?? silentLog;
  let inFlight: Promise<StopAllOutcome> | undefined;

  const once = async (): Promise<StopAllOutcome> => {
    log.warn("stop-all requested");
    try {
      const result = await deps.client.stopAll(deps.timeoutMs ?? 4_000);
      deps.onStopped?.();
      deps.notify({
        title: deps.t("notify.stopped.title"),
        body: deps.t("notify.stopped.body", { runs: result.stoppedRuns.length, tasks: result.pausedTasks.length }),
        urgent: false,
      });
      if (result.errors.length) log.warn(`stop-all partial: ${result.errors.map((e) => `${e.target}: ${e.error}`).join("; ")}`);
      return { kind: "stopped", result };
    } catch (err) {
      const detail = errorText(err);
      log.error("stop-all request failed", err);
      if (deps.supervisor.owns() && deps.supervisor.kill(`stopped by the user: ${detail}`)) {
        deps.onStopped?.();
        deps.notify({ title: deps.t("notify.stopped.title"), body: deps.t("notify.stopKilled.body"), urgent: false });
        return { kind: "killed", detail };
      }
      deps.notify({ title: deps.t("notify.stopFailed.title"), body: deps.t("notify.stopFailed.body", { detail }), urgent: true });
      return { kind: "failed", detail };
    }
  };

  return () => {
    inFlight ??= once().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}
