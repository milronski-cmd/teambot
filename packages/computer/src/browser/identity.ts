import type { BrowserProduct } from "./detect.ts";

/**
 * What sites see of a browser. Agents and the login station use one identity, so a session made
 * in the station is not rejected when it shows up in an agent's browser.
 */
export interface BrowserIdentity {
  userAgent: string;
  locale: string;
  timezoneId: string;
  viewport: { width: number; height: number };
}

function platformToken(platform: NodeJS.Platform): string {
  if (platform === "win32") return "Windows NT 10.0; Win64; x64";
  if (platform === "darwin") return "Macintosh; Intel Mac OS X 10_15_7";
  return "X11; Linux x86_64";
}

/** Headed-Chrome user agent in Chrome's reduced format (major version only), never "HeadlessChrome". */
export function buildUserAgent(product: BrowserProduct, version: string, platform: NodeJS.Platform): string {
  const major = /^(\d+)/.exec(version)?.[1] ?? "0";
  const base = `Mozilla/5.0 (${platformToken(platform)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  return product === "msedge" ? `${base} Edg/${major}.0.0.0` : base;
}

export function systemLocale(): string {
  return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
}

export function systemTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function buildIdentity(opts: {
  product: BrowserProduct;
  version: string;
  platform?: NodeJS.Platform;
  locale?: string;
  timezoneId?: string;
  viewport?: { width: number; height: number };
}): BrowserIdentity {
  return {
    userAgent: buildUserAgent(opts.product, opts.version, opts.platform ?? process.platform),
    locale: opts.locale ?? systemLocale(),
    timezoneId: opts.timezoneId ?? systemTimezone(),
    viewport: opts.viewport ?? { width: 1280, height: 800 },
  };
}
