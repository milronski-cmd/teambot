import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Locale } from "@teambot/contracts";
import nl from "./nl.json";
import en from "./en.json";

export type Dict = typeof nl;
const enDict: Dict = en;
const DICTS: Record<Locale, Dict> = { nl, en: enDict };

type Leaves<T> = { [K in keyof T & string]: T[K] extends string ? K : `${K}.${Leaves<T[K]>}` }[keyof T & string];
type StripPlural<K extends string> = K extends `${infer B}_one` ? B : K extends `${infer B}_other` ? B : K;
export type TKey = StripPlural<Leaves<Dict>>;
export type TVars = Record<string, string | number>;
export type TFn = (key: TKey, vars?: TVars) => string;

function lookup(dict: unknown, path: string): string | undefined {
  let node: unknown = dict;
  for (const part of path.split(".")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === "string" ? node : undefined;
}

export function translate(locale: Locale, key: string, vars?: TVars): string {
  const dict = DICTS[locale];
  let text: string | undefined;
  if (vars && typeof vars.count === "number") {
    const rule = new Intl.PluralRules(locale).select(vars.count);
    text = lookup(dict, `${key}_${rule}`) ?? lookup(dict, `${key}_other`);
  }
  text ??= lookup(dict, key) ?? lookup(DICTS.nl, key) ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

export interface Formatters {
  date(iso: string | undefined, style?: "short" | "long"): string;
  time(iso: string | undefined): string;
  dateTime(iso: string | undefined): string;
  relative(iso: string | undefined, now?: Date): string;
  money(usd: number): string;
  number(n: number, digits?: number): string;
  /** A measured value of unknown scale (a CTR of 0.021, a position of 6.4, 862 clicks) without losing its digits. */
  metric(n: number): string;
  percent(fraction: number): string;
}

export function formatters(locale: Locale): Formatters {
  const tag = locale === "nl" ? "nl-NL" : "en-GB";
  const valid = (iso: string | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso) : undefined);
  const rtf = new Intl.RelativeTimeFormat(tag, { numeric: "auto" });
  return {
    date(iso, style = "short") {
      const d = valid(iso);
      if (!d) return "—";
      return d.toLocaleDateString(tag, style === "long" ? { weekday: "long", day: "numeric", month: "long" } : { day: "numeric", month: "short" });
    },
    time(iso) {
      const d = valid(iso);
      return d ? d.toLocaleTimeString(tag, { hour: "2-digit", minute: "2-digit" }) : "—";
    },
    dateTime(iso) {
      const d = valid(iso);
      return d ? d.toLocaleString(tag, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";
    },
    relative(iso, now = new Date()) {
      const d = valid(iso);
      if (!d) return "—";
      const sec = Math.round((d.getTime() - now.getTime()) / 1000);
      const abs = Math.abs(sec);
      if (abs < 45) return rtf.format(0, "second");
      if (abs < 3600) return rtf.format(Math.round(sec / 60), "minute");
      if (abs < 86400) return rtf.format(Math.round(sec / 3600), "hour");
      if (abs < 86400 * 30) return rtf.format(Math.round(sec / 86400), "day");
      return d.toLocaleDateString(tag, { day: "numeric", month: "short", year: "numeric" });
    },
    money(usd) {
      return new Intl.NumberFormat(tag, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: usd > 0 && usd < 0.1 ? 3 : 2 }).format(usd);
    },
    number(n, digits = 0) {
      return new Intl.NumberFormat(tag, { maximumFractionDigits: digits }).format(n);
    },
    metric(n) {
      const small = n !== 0 && Math.abs(n) < 10;
      return new Intl.NumberFormat(tag, small ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 1 }).format(n);
    },
    percent(fraction) {
      return new Intl.NumberFormat(tag, { style: "percent", maximumFractionDigits: 0 }).format(fraction);
    },
  };
}

interface I18nValue {
  locale: Locale;
  setLocale(l: Locale): void;
  t: TFn;
  fmt: Formatters;
}

const I18nContext = createContext<I18nValue | null>(null);
const STORAGE_KEY = "teambot.locale";

function initialLocale(fallback: Locale): Locale {
  try {
    const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (stored === "nl" || stored === "en") return stored;
  } catch {
    // storage may be unavailable (private mode); fall back
  }
  return fallback;
}

export function I18nProvider({ children, locale: forced, defaultLocale = "nl" }: { children: ReactNode; locale?: Locale; defaultLocale?: Locale }) {
  const [locale, setLocaleState] = useState<Locale>(() => forced ?? initialLocale(defaultLocale));
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  const setLocale = useCallback((l: Locale) => {
    setLocaleState(l);
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, l);
    } catch {
      // ignore storage errors
    }
  }, []);
  const value = useMemo<I18nValue>(
    () => ({ locale, setLocale, t: (key, vars) => translate(locale, key, vars), fmt: formatters(locale) }),
    [locale, setLocale],
  );
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nValue {
  const v = useContext(I18nContext);
  if (!v) throw new Error("useI18n outside I18nProvider");
  return v;
}
