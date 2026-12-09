import { useState } from "react";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { ErrorState, LoadingRows } from "../components/common.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";

const pre = "mt-2 whitespace-pre-wrap break-words rounded-lg border border-line bg-sunken p-3 font-mono text-xs text-ink-2";

/** TeamBot's licence and, in the installed app, THIRD_PARTY_LICENSES.txt (GET /licenses), loaded when opened. */
export function LicensesButton() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button variant="secondary" size="md" onClick={() => setOpen(true)}>
        {t("about.open")}
      </Button>
      {open ? (
        <DialogContent side="right" title={t("about.licenses")} description={t("about.licensesHint")} closeLabel={t("common.close")}>
          <LicensesBody />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function LicensesBody() {
  const licenses = useApiQuery("licenses", undefined, { staleTime: Infinity });
  const l = licenses.data;
  return (
    <div className="space-y-5 px-5 py-4">
      {licenses.isLoading ? <LoadingRows rows={4} /> : null}
      {licenses.isError ? <ErrorState error={licenses.error} onRetry={() => void licenses.refetch()} /> : null}
      {l ? <Texts thirdParty={l.thirdParty} teambot={l.teambot} /> : null}
    </div>
  );
}

function Texts({ thirdParty, teambot }: { thirdParty: string | null; teambot: string }) {
  const { t } = useI18n();
  return (
    <>
      <section>
        <h3 className="text-sm font-semibold text-ink">{t("about.thirdParty")}</h3>
        {thirdParty ? <pre className={pre}>{thirdParty}</pre> : <p className="mt-1 text-sm text-ink-3">{t("about.thirdPartyDev")}</p>}
        <p className="mt-2 text-xs text-ink-3">{t("about.electron")}</p>
      </section>
      {teambot ? (
        <section>
          <h3 className="text-sm font-semibold text-ink">{t("about.teambot")}</h3>
          <pre className={pre}>{teambot}</pre>
        </section>
      ) : null}
    </>
  );
}
