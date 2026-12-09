import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { callApi, useApiQuery, useServices } from "../api/hooks.ts";
import { useTheme, type ThemePref } from "../lib/theme.tsx";

/**
 * Settings.theme is the theme the desktop window opens in (its background is painted before the page), so the
 * dashboard follows it like Settings.locale: a new value there (first load, the settings screen, another window)
 * becomes the dashboard's theme. Not rendered on demo data (no engine).
 */
export function ThemeSync() {
  const { setPref } = useTheme();
  const server = useApiQuery("settings").data?.theme;
  const seen = useRef<ThemePref | undefined>(undefined);
  useEffect(() => {
    if (!server || server === seen.current) return;
    seen.current = server;
    setPref(server);
  }, [server, setPref]);
  return null;
}

/** Switches the theme (sidebar, command bar) and saves it as Settings.theme. */
export function useSwitchTheme(): (p: ThemePref) => void {
  const { setPref } = useTheme();
  const { api, demo } = useServices();
  const qc = useQueryClient();
  return (p) => {
    setPref(p);
    if (demo) return;
    void (async () => {
      const current = await callApi(api, "settings");
      if (current.theme !== p) await callApi(api, "saveSettings", { body: { ...current, theme: p } });
      await qc.invalidateQueries({ queryKey: ["settings"] });
    })().catch(() => {
      // A paired phone may not change settings (local only): its dashboard switches, Settings.theme stays.
    });
  };
}
