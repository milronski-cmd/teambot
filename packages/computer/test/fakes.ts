import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { AgentDefinition, nowIso, type Approval, type ApprovalService, type Login, type ToolContext, type Vault } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import type { BrowserLauncher, LaunchOptions } from "../src/browser/launcher.ts";
import type { StoredCookie } from "../src/logins/session.ts";

type Handler = (...args: unknown[]) => void;

class Emitter {
  private handlers = new Map<string, Handler[]>();
  on(ev: string, fn: Handler): this {
    this.handlers.set(ev, [...(this.handlers.get(ev) ?? []), fn]);
    return this;
  }
  once(ev: string, fn: Handler): this {
    const wrap: Handler = (...a) => {
      this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((h) => h !== wrap));
      fn(...a);
    };
    return this.on(ev, wrap);
  }
  off(ev: string, fn: Handler): this {
    this.handlers.set(ev, (this.handlers.get(ev) ?? []).filter((h) => h !== fn));
    return this;
  }
  emit(ev: string, ...args: unknown[]): void {
    for (const h of this.handlers.get(ev) ?? []) h(...args);
  }
}

export class FakeLocator {
  clicks = 0;
  filled: string[] = [];
  pressed: string[] = [];
  page: FakePage;
  selector: string;
  constructor(page: FakePage, selector: string) {
    this.page = page;
    this.selector = selector;
  }
  async click() {
    this.clicks++;
    this.page.log.push(`click ${this.selector}`);
    if (this.page.clickNavigatesTo) {
      this.page.currentUrl = this.page.clickNavigatesTo;
      this.page.emit("framenavigated", this.page.mainFrame());
    }
  }
  async fill(text: string) {
    this.filled.push(text);
    this.page.log.push(`fill ${this.selector} ${text}`);
  }
  async press(key: string) {
    this.pressed.push(key);
    this.page.log.push(`press ${this.selector} ${key}`);
  }
  async innerText() {
    return this.selector === "body" ? this.page.bodyText : `text of ${this.selector}`;
  }
  async count() {
    return this.selector.includes("password") ? (this.page.hasPassword ? 1 : 0) : 1;
  }
  first() {
    return this;
  }
  async waitFor() {
    if (this.page.visible.includes(this.selector)) return;
    const err = new Error(`waiting for ${this.selector} timed out`);
    err.name = this.selector.startsWith("!") ? "Error" : "TimeoutError";
    throw err;
  }
}

export class FakePage extends Emitter {
  log: string[] = [];
  currentUrl = "about:blank";
  closed = false;
  bodyText = "Hello page";
  snapshot = '- button "Go" [ref=e2]';
  hasPassword = false;
  /** Selectors that are visible on this page (for loggedInSelector checks). */
  visible: string[] = [];
  localStorageWrites: { origin: string; items: { name: string; value: string }[] }[] = [];
  routed = false;
  ctx: FakeContext;
  casting = false;
  onFrame: ((f: { data: Buffer; timestamp: number; viewportWidth: number; viewportHeight: number }) => void) | undefined;
  clickNavigatesTo: string | undefined;
  /** Navigations to URLs matching this go to the login page instead. */
  redirectTo: string | undefined;
  constructor(ctx: FakeContext) {
    super();
    this.ctx = ctx;
  }
  context() {
    return this.ctx as unknown as BrowserContext;
  }
  readonly main = {};
  mainFrame() {
    return this.main;
  }
  isClosed() {
    return this.closed;
  }
  url() {
    return this.currentUrl;
  }
  async title() {
    return `Title of ${this.currentUrl}`;
  }
  async goto(url: string) {
    this.currentUrl = this.redirectTo ?? url;
    this.log.push(`goto ${url}`);
    return { status: () => 200 };
  }
  async route() {
    this.routed = true;
  }
  async evaluate(_fn: unknown, items: { name: string; value: string }[]) {
    this.localStorageWrites.push({ origin: new URL(this.currentUrl).origin, items });
  }
  async close() {
    this.closed = true;
    this.emit("close");
  }
  async ariaSnapshot() {
    return this.snapshot;
  }
  getByRef(ref: string) {
    return new FakeLocator(this, `ref=${ref}`);
  }
  locator(sel: string) {
    return new FakeLocator(this, sel);
  }
  async waitForLoadState() {}
  async screenshot(opts: { path: string }) {
    writeFileSync(opts.path, "png");
    this.log.push(`screenshot ${opts.path}`);
  }
  screencast = {
    start: async (o: { onFrame?: FakePage["onFrame"] }) => {
      this.casting = true;
      this.onFrame = o.onFrame;
      return { [Symbol.dispose]: () => {} };
    },
    stop: async () => {
      this.casting = false;
      this.onFrame = undefined;
    },
  };
  frame(n = 1) {
    for (let i = 0; i < n; i++) this.onFrame?.({ data: Buffer.from(`frame${i}`), timestamp: i, viewportWidth: 1280, viewportHeight: 800 });
  }
}

export class FakeContext extends Emitter {
  cookieJar: StoredCookie[] = [];
  pagesList: FakePage[] = [];
  closed = false;
  routes = 0;
  cleared: string[] = [];
  added: StoredCookie[][] = [];
  opts: LaunchOptions;
  constructor(opts: LaunchOptions) {
    super();
    this.opts = opts;
    this.pagesList.push(new FakePage(this));
  }
  pages() {
    return this.pagesList.filter((p) => !p.closed);
  }
  async newPage() {
    const p = new FakePage(this);
    this.pagesList.push(p);
    this.emit("page", p);
    return p;
  }
  async addCookies(cookies: StoredCookie[]) {
    this.added.push(cookies);
    for (const c of cookies) {
      this.cookieJar = this.cookieJar.filter((x) => !(x.name === c.name && x.domain === c.domain && x.path === c.path));
      this.cookieJar.push(c);
    }
  }
  async cookies() {
    return this.cookieJar;
  }
  async clearCookies(o: { domain: string }) {
    this.cleared.push(o.domain);
    this.cookieJar = this.cookieJar.filter((c) => c.domain !== o.domain);
  }
  async storageState() {
    return { cookies: this.cookieJar, origins: [] };
  }
  async route() {
    this.routes++;
  }
  async unroute() {
    this.routes--;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  /** Simulates the browser dying or the user closing its window. */
  crash() {
    void this.close();
  }
}

export class FakeLauncher implements BrowserLauncher {
  launches: LaunchOptions[] = [];
  contexts: FakeContext[] = [];
  failNext = 0;
  delayMs = 0;
  /** Called for every new browser before it is handed out (set up pages per test). */
  onContext: ((ctx: FakeContext, opts: LaunchOptions) => void) | undefined;
  version = async () => "143.0.7499.40";
  async launch(opts: LaunchOptions) {
    this.launches.push(opts);
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("profile in use");
    }
    const ctx = new FakeContext(opts);
    this.onContext?.(ctx, opts);
    this.contexts.push(ctx);
    const closed = new Promise<void>((resolve) => ctx.once("close", () => resolve()));
    return {
      context: ctx as unknown as BrowserContext,
      cdpUrl: `http://127.0.0.1:${9000 + this.launches.length}`,
      closed,
      close: () => ctx.close(),
    };
  }
  get last(): FakeContext {
    return this.contexts[this.contexts.length - 1]!;
  }
}

export class FakeVault implements Vault {
  list: Login[] = [];
  secrets = new Map<string, Record<string, string>>();
  setCalls = 0;
  logins() {
    return this.list;
  }
  upsertLogin(l: Login) {
    this.list = [...this.list.filter((x) => x.id !== l.id), l];
    return l;
  }
  async setSecret(id: string, s: Record<string, string>) {
    this.setCalls++;
    this.secrets.set(id, s);
  }
  async getSecret(id: string) {
    return this.secrets.get(id);
  }
  async removeLogin(id: string) {
    this.list = this.list.filter((x) => x.id !== id);
    this.secrets.delete(id);
  }
}

export class FakeApprovals implements ApprovalService {
  /** How waitFor answers; "hold" waits until decide() or the caller's signal aborts. */
  decision: { status: "approved" | "denied"; scope: "once" | "task" | "always-for-agent" } | "hold" = { status: "approved", scope: "once" };
  requested: Approval[] = [];
  private waiters = new Map<string, (a: Approval) => void>();
  request(a: Omit<Approval, "id" | "status" | "createdAt" | "expiresAt">): Approval {
    const full: Approval = { ...a, id: `apr_${this.requested.length + 1}`, status: "pending", createdAt: nowIso() };
    this.requested.push(full);
    return full;
  }
  get(id: string): Approval | undefined {
    return this.requested.find((r) => r.id === id);
  }
  decide(id: string, approve: boolean, scope: Approval["scope"]): Approval {
    const i = this.requested.findIndex((r) => r.id === id);
    const decided: Approval = { ...this.requested[i]!, status: approve ? "approved" : "denied", ...(scope ? { scope } : {}) };
    this.requested[i] = decided;
    this.waiters.get(id)?.(decided);
    this.waiters.delete(id);
    return decided;
  }
  pending() {
    return this.requested.filter((r) => r.status === "pending");
  }
  decided() {
    return this.requested.filter((r) => r.status !== "pending");
  }
  async waitFor(id: string, signal?: AbortSignal): Promise<Approval> {
    const current = this.get(id)!;
    if (current.status !== "pending") return current;
    const d = this.decision;
    if (d !== "hold") return this.decide(id, d.status === "approved", d.scope);
    return new Promise<Approval>((resolve, reject) => {
      this.waiters.set(id, resolve);
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
}

export function cookie(name: string, domain: string, expires = Math.floor(Date.now() / 1000) + 3600, value = `${name}-v`): StoredCookie {
  return { name, value, domain, path: "/", expires, httpOnly: true, secure: true, sameSite: "Lax" };
}

export function login(id: string, over: Partial<Login> = {}): Login {
  return {
    id,
    label: id,
    service: "site",
    kind: "browser-session",
    sites: [`${id}.example`],
    allowedAgentIds: [],
    concurrency: "parallel",
    status: "needs-login",
    createdAt: nowIso(),
    ...over,
  };
}

export function agent(id: string, over: { logins?: string[]; pc?: "none" | "view" | "operate-with-approval" | "full"; sitesAllowed?: string[]; sitesBlocked?: string[] } = {}): AgentDefinition {
  return AgentDefinition.parse({
    id,
    slug: id.replace(/_/g, "-").toLowerCase(),
    name: `Agent ${id}`,
    role: "tester",
    model: { primary: "local:test" },
    access: {
      logins: over.logins ?? [],
      pc: over.pc ?? "none",
      sitesAllowed: over.sitesAllowed ?? [],
      sitesBlocked: over.sitesBlocked ?? [],
    },
    createdAt: nowIso(),
    updatedAt: nowIso(),
  });
}

export function ctxFor(a: AgentDefinition, extra: Partial<ToolContext> = {}): ToolContext {
  return { agent: a, runId: "run_test", reportCost: () => {}, lookupCall: () => undefined, ...extra };
}

export function tempHome(): { dir: string; cleanup: () => void } {
  // The long form: a Windows temp folder can be an 8.3 short path (C:\Users\RUNNER~1\…) that realpath expands.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "tb-computer-")));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

export function eventBus() {
  const bus = new EventLog(Db.memory());
  const seen: { type: string; data: unknown }[] = [];
  bus.subscribe((e) => seen.push({ type: e.type, data: e.data }));
  return { bus, seen };
}
