import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { Locale } from "@teambot/contracts";
import { callApi, useApiQuery, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";

/**
 * The engine writes what the person reads (approval cards, routine names, notifications) in Settings.locale
 * (CONTRACT-DECISIONS section 16), so the dashboard follows Settings.locale: a new value there (first load, the
 * settings screen, another window) becomes the dashboard's language. Not rendered on demo data (no engine).
 */
export function LocaleSync() {
  const { setLocale } = useI18n();
  const server = useApiQuery("settings").data?.locale;
  const seen = useRef<Locale | undefined>(undefined);
  useEffect(() => {
    if (!server || server === seen.current) return;
    seen.current = server;
    setLocale(server);
  }, [server, setLocale]);
  return null;
}

/** Switches the dashboard's language and saves it as Settings.locale, so the engine writes in it too. */
export function useSwitchLocale(): (l: Locale) => void {
  const { setLocale } = useI18n();
  const { api, demo } = useServices();
  const qc = useQueryClient();
  return (l) => {
    setLocale(l);
    if (demo) return;
    void (async () => {
      const current = await callApi(api, "settings");
      if (current.locale !== l) await callApi(api, "saveSettings", { body: { ...current, locale: l } });
      await qc.invalidateQueries({ queryKey: ["settings"] });
    })().catch(() => {
      // A paired phone may not change settings (local only): its dashboard switches, the engine keeps Settings.locale.
    });
  };
}
