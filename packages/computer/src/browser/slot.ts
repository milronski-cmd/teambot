import type { BrowserContext, Page } from "playwright-core";
import type { Frame } from "@teambot/contracts";
import { LatestQueue } from "../util/sync.ts";
import type { BrowserLauncher, LaunchedBrowser } from "./launcher.ts";
import type { BrowserIdentity } from "./identity.ts";

export type SlotState = "starting" | "ready" | "busy" | "sleeping" | "stopped" | "error";

export interface SlotOptions {
  key: string;
  profileDir: string;
  headless: boolean;
  exposeCdp: boolean;
  /** Close the browser after this long without tool calls or viewers. 0 = never. */
  idleMs: number;
  launcher: BrowserLauncher;
  browser: () => Promise<{ executablePath: string; identity: BrowserIdentity }>;
  now?: () => number;
  /** Runs before every launch (ends browsers a crashed engine left on the profile). */
  beforeLaunch?: () => Promise<void>;
  /** Runs after every (re)launch, before the browser is handed out (logins, site policy). */
  onLaunched?: (context: BrowserContext) => Promise<void>;
  /** Runs before an idle or release close while the browser is still there (session write-back). */
  beforeClose?: (context: BrowserContext) => Promise<void>;
  /** Runs whenever the browser went away (idle, release, crash, window closed). */
  onClosed?: (reason: "idle" | "release" | "crash") => void;
  onState?: (state: SlotState) => void;
  log?: (msg: string) => void;
}

/** Launch failures (incl. a browser that dies right after starting) tolerated before the slot pauses. */
export const MAX_FAILURES = 3;
export const FAILURE_WINDOW_MS = 10 * 60_000;
export const COOLDOWN_MS = 10 * 60_000;
const EARLY_EXIT_MS = 30_000;

/**
 * One browser with a persistent profile (an agent's computer or the login station).
 * Guards against the relaunch loops seen in other platforms: one launch in flight, no automatic
 * relaunch after a crash, and a cooldown after repeated failures. The profile directory never
 * changes, so a failed start can never silently continue on an empty profile.
 */
export class BrowserSlot {
  readonly key: string;
  readonly profileDir: string;
  state: SlotState = "sleeping";
  startedAt: number | undefined;
  cdpUrl: string | undefined;
  lastError: string | undefined;
  private o: SlotOptions;
  private browser: LaunchedBrowser | undefined;
  private launching: Promise<LaunchedBrowser> | undefined;
  private closing = false;
  private closingDone: Promise<void> | undefined;
  private failures: number[] = [];
  private cooldownUntil = 0;
  private busy = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private active: Page | undefined;
  private viewers = new Set<LatestQueue<Frame>>();
  private castPage: Page | undefined;

  constructor(o: SlotOptions) {
    this.o = o;
    this.key = o.key;
    this.profileDir = o.profileDir;
  }

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private setState(s: SlotState): void {
    if (this.state === s) return;
    this.state = s;
    this.o.onState?.(s);
  }

  get running(): boolean {
    return this.browser !== undefined;
  }

  get context(): BrowserContext | undefined {
    return this.browser?.context;
  }

  pausedUntil(): number | undefined {
    return this.cooldownUntil > this.now() ? this.cooldownUntil : undefined;
  }

  private recordFailure(reason: string): void {
    const now = this.now();
    this.lastError = reason;
    this.failures = [...this.failures.filter((t) => now - t < FAILURE_WINDOW_MS), now];
    if (this.failures.length >= MAX_FAILURES) {
      this.cooldownUntil = now + COOLDOWN_MS;
      this.failures = [];
      this.o.log?.(`browser ${this.key} failed ${MAX_FAILURES} times; paused until ${new Date(this.cooldownUntil).toISOString()}`);
    }
  }

  /** Starts the browser if needed. Concurrent callers share one launch. */
  async ensure(): Promise<LaunchedBrowser> {
    // A close in progress (e.g. idle close writing the session back) finishes before a new launch.
    while (this.closingDone) await this.closingDone;
    if (this.browser) return this.browser;
    if (this.launching) return this.launching;
    const paused = this.pausedUntil();
    if (paused) {
      this.setState("error");
      throw new Error(`browser did not start ${MAX_FAILURES} times in a row (${this.lastError ?? "unknown error"}); next try after ${new Date(paused).toISOString()}`);
    }
    this.setState("starting");
    this.launching = (async () => {
      const { executablePath, identity } = await this.o.browser();
      await this.o.beforeLaunch?.();
      const launched = await this.o.launcher.launch({
        userDataDir: this.profileDir,
        executablePath,
        headless: this.o.headless,
        identity,
        exposeCdp: this.o.exposeCdp,
      });
      try {
        await this.o.onLaunched?.(launched.context);
      } catch (err) {
        await launched.close();
        throw err;
      }
      return launched;
    })();
    try {
      const launched = await this.launching;
      this.browser = launched;
      this.cdpUrl = launched.cdpUrl;
      this.startedAt = this.now();
      this.lastError = undefined;
      this.watch(launched);
      this.setState(this.busy > 0 ? "busy" : "ready");
      this.armIdle();
      if (this.viewers.size > 0) void this.restartCast();
      return launched;
    } catch (err) {
      this.recordFailure(err instanceof Error ? err.message : String(err));
      this.setState(this.pausedUntil() ? "error" : "sleeping");
      throw err;
    } finally {
      this.launching = undefined;
    }
  }

  private watch(launched: LaunchedBrowser): void {
    const ctx = launched.context;
    const pages = ctx.pages();
    this.active = pages[pages.length - 1];
    ctx.on("page", (p: Page) => {
      this.active = p;
      if (this.viewers.size > 0) void this.restartCast();
    });
    void launched.closed.then(() => {
      if (this.browser !== launched) return;
      const early = this.startedAt !== undefined && this.now() - this.startedAt < EARLY_EXIT_MS;
      this.browser = undefined;
      this.active = undefined;
      this.castPage = undefined;
      this.cdpUrl = undefined;
      this.clearIdle();
      if (this.closing) return;
      if (early) this.recordFailure("browser exited right after starting");
      this.setState(this.pausedUntil() ? "error" : "sleeping");
      this.o.onClosed?.("crash");
    });
  }

  /** The tab tools act on: the newest open tab, or a new one. */
  async page(): Promise<Page> {
    const { context } = await this.ensure();
    if (this.active && !this.active.isClosed()) return this.active;
    const open = context.pages().filter((p) => !p.isClosed());
    this.active = open[open.length - 1] ?? (await context.newPage());
    return this.active;
  }

  /** Runs one tool action: keeps the computer awake and "busy" while it runs. */
  async run<T>(fn: (page: Page, context: BrowserContext) => Promise<T>): Promise<T> {
    this.busy++;
    this.clearIdle();
    try {
      const page = await this.page();
      if (this.browser) this.setState("busy");
      return await fn(page, page.context());
    } finally {
      this.busy--;
      if (this.busy === 0 && this.browser) this.setState("ready");
      this.armIdle();
    }
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  private armIdle(): void {
    this.clearIdle();
    if (!this.browser || this.o.idleMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.busy > 0 || this.viewers.size > 0) return this.armIdle();
      void this.close("idle");
    }, this.o.idleMs);
    this.idleTimer.unref?.();
  }

  /** Closes the browser; the profile stays. "release" also ends live viewers. */
  async close(reason: "idle" | "release"): Promise<void> {
    while (this.closingDone) await this.closingDone;
    const done = this.doClose(reason);
    this.closingDone = done.then(() => undefined, () => undefined);
    try {
      await done;
    } finally {
      this.closingDone = undefined;
    }
  }

  private async doClose(reason: "idle" | "release"): Promise<void> {
    this.clearIdle();
    const launching = this.launching;
    if (launching) await launching.catch(() => undefined);
    const b = this.browser;
    this.closing = true;
    try {
      if (b) {
        await this.o.beforeClose?.(b.context).catch((err: unknown) => this.o.log?.(`before-close for ${this.key} failed: ${err instanceof Error ? err.message : String(err)}`));
        await this.stopCast();
        this.browser = undefined;
        this.active = undefined;
        this.cdpUrl = undefined;
        await b.close();
        this.o.onClosed?.(reason);
      }
    } finally {
      this.closing = false;
    }
    if (reason === "release") {
      for (const v of [...this.viewers]) v.close();
      this.failures = [];
      this.cooldownUntil = 0;
      this.setState("stopped");
    } else {
      this.setState("sleeping");
    }
  }

  /** Live view: JPEG frames of the active tab until `signal` aborts. Watching never starts a sleeping computer. */
  screencast(signal?: AbortSignal): AsyncIterable<Frame> {
    const onAbort = () => queue.close();
    const queue: LatestQueue<Frame> = new LatestQueue<Frame>(2, () => {
      signal?.removeEventListener("abort", onAbort);
      this.viewers.delete(queue);
      if (this.viewers.size === 0) {
        void this.stopCast();
        this.armIdle();
      }
    });
    if (signal?.aborted) {
      queue.close();
      return queue;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    this.viewers.add(queue);
    if (this.browser && this.viewers.size === 1) void this.restartCast();
    return queue;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  private async stopCast(): Promise<void> {
    const p = this.castPage;
    this.castPage = undefined;
    if (p && !p.isClosed()) await p.screencast.stop().catch(() => {});
  }

  private async restartCast(): Promise<void> {
    if (!this.browser) return;
    const target = this.active && !this.active.isClosed() ? this.active : undefined;
    if (!target || target === this.castPage) return;
    await this.stopCast();
    this.castPage = target;
    try {
      await target.screencast.start({
        quality: 60,
        onFrame: (f) => {
          if (this.castPage !== target) return;
          const frame: Frame = { data: f.data, mime: "image/jpeg", width: f.viewportWidth, height: f.viewportHeight, at: this.now() };
          for (const v of this.viewers) v.push(frame);
        },
      });
    } catch (err) {
      this.o.log?.(`screencast failed for ${this.key}: ${err instanceof Error ? err.message : String(err)}`);
      if (this.castPage === target) this.castPage = undefined;
    }
    target.once("close", () => {
      if (this.castPage !== target) return;
      this.castPage = undefined;
      const open = this.browser?.context.pages().filter((p) => !p.isClosed()) ?? [];
      this.active = open[open.length - 1];
      if (this.viewers.size > 0) void this.restartCast();
    });
  }
}
