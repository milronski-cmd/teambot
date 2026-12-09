import type { HostControl, StopAllResult } from "@teambot/contracts";
import { errorText, silentLog, type Log } from "./log.ts";
import type { EngineClient } from "./engine/client.ts";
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
  /** The engine confirmed (or its process is gone): clear what the shell shows about running work. */
  onStopped?: (outcome: StopAllOutcome) => void;
  log?: Log;
  timeoutMs?: number;
}

/** Shares one in-flight promise between presses (key repeat, menu and button at once). */
function single<T>(fn: () => Promise<T>): () => Promise<T> {
  let inFlight: Promise<T> | undefined;
  return () => {
    inFlight ??= fn().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

/**
 * The kill switch behind the tray item: POST /api/v1/stop-all (gate halted, host control stopped, scheduler
 * stopped, tasks paused, runs stopped, computers released). When the engine does not answer in time and runs under
 * this shell, its process is ended without restart, so durable jobs do not resume on their own.
 */
export function createStopAll(deps: StopAllDeps): () => Promise<StopAllOutcome> {
  const log = deps.log ?? silentLog;
  return single(async (): Promise<StopAllOutcome> => {
    log.warn("stop-all requested");
    try {
      const result = await deps.client.stopAll(deps.timeoutMs ?? 4_000);
      const outcome: StopAllOutcome = { kind: "stopped", result };
      deps.onStopped?.(outcome);
      deps.notify({
        title: deps.t("notify.stopped.title"),
        body: deps.t("notify.stopped.body", { runs: result.stoppedRuns.length, tasks: result.pausedTasks.length }),
        urgent: false,
      });
      if (result.errors.length) log.warn(`stop-all partial: ${result.errors.map((e) => `${e.target}: ${e.error}`).join("; ")}`);
      return outcome;
    } catch (err) {
      const detail = errorText(err);
      log.error("stop-all request failed", err);
      if (deps.supervisor.owns() && deps.supervisor.kill(`stopped by the user: ${detail}`)) {
        const outcome: StopAllOutcome = { kind: "killed", detail };
        deps.onStopped?.(outcome);
        deps.notify({ title: deps.t("notify.stopped.title"), body: deps.t("notify.stopKilled.body"), urgent: false });
        return outcome;
      }
      deps.notify({ title: deps.t("notify.stopFailed.title"), body: deps.t("notify.stopFailed.body", { detail }), urgent: true });
      return { kind: "failed", detail };
    }
  });
}

export type ResumeAllOutcome = { kind: "resumed" } | { kind: "failed"; detail: string };

/** POST /api/v1/resume-all: gate and scheduler run again; paused tasks stay paused until resumed one by one. */
export function createResumeAll(deps: {
  client: Pick<EngineClient, "resumeAll">;
  notify: (n: DesktopNotice) => void;
  t: Translate;
  onResumed?: () => void;
  log?: Log;
}): () => Promise<ResumeAllOutcome> {
  const log = deps.log ?? silentLog;
  return single(async (): Promise<ResumeAllOutcome> => {
    log.info("resume-all requested");
    try {
      await deps.client.resumeAll();
      deps.onResumed?.();
      deps.notify({ title: deps.t("notify.resumed.title"), body: deps.t("notify.resumed.body"), urgent: false });
      return { kind: "resumed" };
    } catch (err) {
      const detail = errorText(err);
      log.error("resume-all request failed", err);
      deps.notify({ title: deps.t("notify.resumeFailed.title"), body: deps.t("notify.stopFailed.body", { detail }), urgent: false });
      return { kind: "failed", detail };
    }
  });
}

export type HostStopOutcome = { kind: "stopped"; host: HostControl } | { kind: "escalated"; detail: string; outcome: StopAllOutcome };

export interface HostStopDeps {
  client: Pick<EngineClient, "hostStop">;
  /** When the engine cannot stop host control itself: the kill switch (which ends an own engine that hangs). */
  escalate: () => Promise<StopAllOutcome>;
  notify: (n: DesktopNotice) => void;
  t: Translate;
  /** The engine's answer is the new HostControl; the indicator follows it right away. */
  onStopped?: (host: HostControl) => void;
  /** Local clock time for stoppedUntil. */
  formatTime?: (iso: string) => string;
  log?: Log;
  timeoutMs?: number;
}

const shortTime = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
};

/**
 * The stop hotkey and the indicator's Stop button: POST /api/v1/host/stop (emergency stop of host control). It is a
 * safety net, so a failed request never ends in silence: it escalates to the kill switch.
 */
export function createHostStop(deps: HostStopDeps): () => Promise<HostStopOutcome> {
  const log = deps.log ?? silentLog;
  const formatTime = deps.formatTime ?? shortTime;
  return single(async (): Promise<HostStopOutcome> => {
    log.warn("host stop requested");
    try {
      const host = await deps.client.hostStop(deps.timeoutMs ?? 2_000);
      deps.onStopped?.(host);
      const body = host.stoppedUntil ? deps.t("notify.hostStopped.until", { time: formatTime(host.stoppedUntil) }) : deps.t("notify.hostStopped.body");
      deps.notify({ title: deps.t("notify.hostStopped.title"), body, urgent: false });
      return { kind: "stopped", host };
    } catch (err) {
      const detail = errorText(err);
      log.error("host stop failed; escalating to stop-all", err);
      return { kind: "escalated", detail, outcome: await deps.escalate() };
    }
  });
}
