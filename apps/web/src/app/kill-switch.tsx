import { useState, useSyncExternalStore } from "react";
import { OctagonX, Play } from "lucide-react";
import type { StopAllResult } from "@teambot/contracts";
import { useApiMutation } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { toast } from "../components/toaster.tsx";

const KEY = "teambot.halted";
const listeners = new Set<() => void>();

/**
 * When this dashboard pressed the kill switch (ISO time), until someone resumes from here. The API has no read for the
 * halted state, so a halt from another client (phone) is not shown; Settings > Security always offers "resume".
 */
function haltedAt(): string | null {
  try {
    return globalThis.localStorage?.getItem(KEY) ?? null;
  } catch {
    return null;
  }
}

function setHalted(at: string | null): void {
  try {
    if (at) globalThis.localStorage?.setItem(KEY, at);
    else globalThis.localStorage?.removeItem(KEY);
  } catch {
    // storage unavailable: the banner just does not survive a reload
  }
  for (const fn of Array.from(listeners)) fn();
}

export function useHalted(): string | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    haltedAt,
    haltedAt,
  );
}

export function useResumeAll() {
  const { t } = useI18n();
  return useApiMutation("resumeAll", {
    invalidate: ["today", "listAgents", "listTasks", "host"],
    onSuccess: () => {
      setHalted(null);
      toast({ title: t("killSwitch.resumed"), body: t("killSwitch.resumedBody"), tone: "success" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
}

function ResultLine({ result }: { result: StopAllResult }) {
  const { t } = useI18n();
  return (
    <ul className="space-y-1 text-[13px] text-ink-2">
      <li>{t("killSwitch.pausedTasks", { count: result.pausedTasks.length })}</li>
      <li>{t("killSwitch.stoppedRuns", { count: result.stoppedRuns.length })}</li>
      <li>{t("killSwitch.releasedComputers", { count: result.releasedComputers.length })}</li>
      {result.errors.map((e, i) => (
        <li key={i} className="text-danger-text">
          {t("killSwitch.error", { target: e.target, error: e.error })}
        </li>
      ))}
    </ul>
  );
}

/** The red button: halts the gate, host control and the scheduler, pauses tasks, stops runs, releases computers. */
export function KillSwitch() {
  const { t } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const [result, setResult] = useState<StopAllResult | null>(null);
  const stop = useApiMutation("stopAll", {
    invalidate: ["today", "listAgents", "listTasks", "computers", "host", "listRuns"],
    onSuccess: (r) => {
      setHalted(new Date().toISOString());
      setResult(r);
    },
    onError: (err) => toast({ title: t("killSwitch.failed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <>
      <Button variant="danger" size="sm" className="w-full" onClick={() => setConfirm(true)}>
        <OctagonX aria-hidden="true" />
        {t("killSwitch.button")}
      </Button>
      {confirm ? (
        <Dialog open onOpenChange={setConfirm}>
          <DialogContent title={t("killSwitch.confirmTitle")} description={t("killSwitch.confirmBody")} closeLabel={t("common.close")}>
            <div className="flex justify-end gap-2 p-5">
              <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
              <Button
                variant="danger"
                disabled={stop.isPending}
                onClick={() => {
                  setConfirm(false);
                  stop.mutate({});
                }}
              >
                <OctagonX aria-hidden="true" />
                {t("killSwitch.confirm")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {result ? (
        <Dialog open onOpenChange={(v) => (!v ? setResult(null) : undefined)}>
          <DialogContent title={t("killSwitch.doneTitle")} description={t("killSwitch.doneBody")} closeLabel={t("common.close")}>
            <div className="space-y-4 p-5">
              <ResultLine result={result} />
              <div className="flex justify-end">
                <Button onClick={() => setResult(null)}>{t("common.close")}</Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

export function HaltedBanner() {
  const { t, fmt } = useI18n();
  const at = useHalted();
  const resume = useResumeAll();
  if (!at) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 border-b border-line bg-danger-soft px-5 py-2.5 text-[13px] text-danger-text">
      <OctagonX className="size-4 shrink-0" aria-hidden="true" />
      <span className="flex-1">{t("killSwitch.halted", { when: fmt.relative(at) })}</span>
      <Button size="sm" onClick={() => resume.mutate({})} disabled={resume.isPending}>
        <Play aria-hidden="true" />
        {t("killSwitch.resume")}
      </Button>
    </div>
  );
}
