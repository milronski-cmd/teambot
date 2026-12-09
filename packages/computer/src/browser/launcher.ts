import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { sleep } from "../util/sync.ts";
import type { BrowserIdentity } from "./identity.ts";

export interface LaunchOptions {
  userDataDir: string;
  executablePath: string;
  headless: boolean;
  identity: BrowserIdentity;
  /** Opens a loopback DevTools port and reports it as cdpUrl. */
  exposeCdp: boolean;
}

export interface LaunchedBrowser {
  context: BrowserContext;
  cdpUrl?: string;
  /** Resolves when the browser is gone: closed by us, crashed, or its window closed by the user. */
  closed: Promise<void>;
  close(): Promise<void>;
}

/** Seam between the service and playwright, so tests never start a real browser. */
export interface BrowserLauncher {
  version(executablePath: string): Promise<string>;
  launch(opts: LaunchOptions): Promise<LaunchedBrowser>;
}

/** Chrome writes "<port>\n<path>" to DevToolsActivePort in the profile when started with --remote-debugging-port=0. */
export async function readDevToolsPort(userDataDir: string, timeoutMs = 5000): Promise<string | undefined> {
  const file = join(userDataDir, "DevToolsActivePort");
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const port = readFileSync(file, "utf8").split(/\r?\n/)[0]?.trim();
      if (port && /^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
    } catch {}
    await sleep(100);
  }
  return undefined;
}

export function chromeArgs(opts: Pick<LaunchOptions, "exposeCdp" | "identity">): string[] {
  const args = [
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    `--lang=${opts.identity.locale}`,
  ];
  if (opts.exposeCdp) args.push("--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0");
  return args;
}

/** extraArgs: more Chrome switches for every launch (e.g. a proxy that keeps a test off the network). */
export function createPlaywrightLauncher(opts: { extraArgs?: string[] } = {}): BrowserLauncher {
  return {
    async version(executablePath) {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.launch({ executablePath, headless: true, args: opts.extraArgs ?? [] });
      try {
        return browser.version();
      } finally {
        await browser.close();
      }
    },
    async launch(o) {
      const { chromium } = await import("playwright-core");
      mkdirSync(o.userDataDir, { recursive: true });
      rmSync(join(o.userDataDir, "DevToolsActivePort"), { force: true });
      const context = await chromium.launchPersistentContext(o.userDataDir, {
        executablePath: o.executablePath,
        headless: o.headless,
        args: [...chromeArgs(o), ...(opts.extraArgs ?? [])],
        ignoreDefaultArgs: ["--enable-automation"],
        userAgent: o.identity.userAgent,
        locale: o.identity.locale,
        timezoneId: o.identity.timezoneId,
        viewport: o.identity.viewport,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
      const closed = new Promise<void>((resolve) => context.once("close", () => resolve()));
      const cdpUrl = o.exposeCdp ? await readDevToolsPort(o.userDataDir) : undefined;
      return {
        context,
        ...(cdpUrl ? { cdpUrl } : {}),
        closed,
        close: async () => {
          await context.close().catch(() => {});
        },
      };
    },
  };
}
