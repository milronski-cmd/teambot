import { useState } from "react";
import { Link2 } from "lucide-react";
import { pairBrowser } from "../api/session.ts";
import { I18nProvider, useI18n } from "../i18n/i18n.tsx";
import { ThemeProvider } from "../lib/theme.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input, Label } from "../components/ui/input.tsx";

function PairForm({ baseUrl, onPaired, fetch }: { baseUrl: string; onPaired: () => void; fetch?: typeof globalThis.fetch }) {
  const { t, locale, setLocale } = useI18n();
  const [code, setCode] = useState("");
  const [name, setName] = useState(() => t("pair.defaultName"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <main className="flex min-h-full items-center justify-center px-5 py-10">
      <form
        className="w-full max-w-sm space-y-5 rounded-xl border border-line bg-surface p-6 shadow-float"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await pairBrowser({ baseUrl, code, name: name.trim() || t("pair.defaultName"), ...(fetch ? { fetch } : {}) });
            onPaired();
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-ink">
            <Link2 className="size-5 text-accent-text" aria-hidden="true" />
            {t("pair.title")}
          </h1>
          <p className="mt-1 text-[13px] text-ink-3">{t("pair.body")}</p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pair-code">{t("pair.code")}</Label>
          <Input id="pair-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" autoFocus required className="font-mono tracking-[0.2em] uppercase" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="pair-name">{t("pair.name")}</Label>
          <Input id="pair-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {error ? (
          <p role="alert" className="rounded-lg bg-danger-soft px-3 py-2 text-[13px] text-danger-text">
            {t("pair.failed", { error })}
          </p>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <button type="button" onClick={() => setLocale(locale === "nl" ? "en" : "nl")} className="text-xs text-ink-3 hover:text-ink">
            {t("language.switch")}
          </button>
          <Button type="submit" variant="primary" disabled={busy || code.replace(/\s+/g, "").length < 6}>
            {t("pair.submit")}
          </Button>
        </div>
      </form>
    </main>
  );
}

/** Shown instead of the dashboard in a browser that is not on the PC and was not paired yet. */
export function PairScreen({ baseUrl, onPaired, fetch }: { baseUrl: string; onPaired: () => void; fetch?: typeof globalThis.fetch }) {
  return (
    <I18nProvider>
      <ThemeProvider>
        <PairForm baseUrl={baseUrl} onPaired={onPaired} {...(fetch ? { fetch } : {})} />
      </ThemeProvider>
    </I18nProvider>
  );
}
