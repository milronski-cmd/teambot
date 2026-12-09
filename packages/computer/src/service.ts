import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page, Route, Request } from "playwright-core";
import {
  actor,
  JOB_KIND,
  newId,
  nowIso,
  ServiceError,
  systemClock,
  type AgentAccess,
  type AgentDefinition,
  type ComputerSession,
  type HostControl,
  type Locale,
  type Login,
  type LoginStationState,
  type RoutineResult,
  type ToolContext,
} from "@teambot/contracts";
import { defaultDetectEnv, findBrowser } from "./browser/detect.ts";
import { buildIdentity, type BrowserIdentity } from "./browser/identity.ts";
import { createPlaywrightLauncher } from "./browser/launcher.ts";
import { freeProfile, systemProcessControl } from "./browser/orphans.ts";
import { BrowserSlot } from "./browser/slot.ts";
import { resolveConfig } from "./config.ts";
import { ContainerBackend } from "./container/runtime.ts";
import { HostController } from "./host/control.ts";
import { findCuaDriver } from "./host/cua.ts";
import { cuaHostDriverFactory, type HostDriver, type HostDriverFactory } from "./host/driver.ts";
import { windowsIdleProbe } from "./host/idle.ts";
import { PresenceTracker } from "./host/presence.ts";
import { t } from "./i18n.ts";
import { LoginLeases, permittedLogins } from "./logins/access.ts";
import {
  captureState,
  clearSiteCookies,
  filterState,
  hasExplicitCheck,
  injectState,
  latestExpiry,
  liveCheckTarget,
  looksLikeLoginWall,
  parseSessionSecret,
  sameSession,
  staticVerdict,
  type SessionSecret,
  type SessionVerdict,
  type StorageState,
} from "./logins/session.ts";
import { DEFAULT_PROMPTS_DIR } from "./prompts.ts";
import { buildTools, type Toolkit } from "./tools/index.ts";
import type { ComputerDeps, ComputerServiceExt, LoginCheckResult } from "./types.ts";
import { agentDirs, stationDir, type AgentDirs } from "./util/paths.ts";
import { runCommand } from "./util/process.ts";
import { checkSite, hostMatches, siteUrl } from "./util/sites.ts";
import { KeyedMutex } from "./util/sync.ts";

type RouteHandler = (route: Route, request: Request) => Promise<void>;

interface AgentComputer {
  agentId: string;
  sessionId: string;
  createdAt: string;
  dirs: AgentDirs;
  slot: BrowserSlot;
  agent?: AgentDefinition;
  /** Sessions put into the running browser, per login, for write-back comparison. */
  applied: Map<string, StorageState>;
  lastApply: { applied: string[]; missing: string[] };
  kind: ComputerSession["kind"];
  /** Site policy in force for the running browser; the route is only installed while there is one. */
  siteAccess?: Pick<AgentAccess, "sitesAllowed" | "sitesBlocked">;
  siteRoute?: RouteHandler;
}

interface Station {
  login: Login;
  slot: BrowserSlot;
  initial?: StorageState;
  latest?: StorageState;
  poll?: ReturnType<typeof setInterval>;
  timeout?: ReturnType<typeof setTimeout>;
  finishing?: Promise<{ saved: boolean; status: Login["status"] }>;
}

const STATION_WRITER = "station";
const RECHECK_DEBOUNCE_MS = 10 * 60_000;
const ALL_REQUESTS = () => true;

/** Which logins were put into an agent's profile, with their sites, so a later revocation can take them out again. */
type LoginRecord = Record<string, string[]>;
const loginRecordFile = (dirs: AgentDirs) => join(dirs.root, "logins.json");

function readLoginRecord(dirs: AgentDirs): LoginRecord {
  try {
    const raw = JSON.parse(readFileSync(loginRecordFile(dirs), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: LoginRecord = {};
    for (const [id, sites] of Object.entries(raw)) {
      if (Array.isArray(sites)) out[id] = sites.filter((x): x is string => typeof x === "string");
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * ComputerService: each agent gets its own browser with a persistent profile (and a Linux desktop
 * container when one is available and enabled), the login station and session vault handling,
 * and opt-in control of the user's own PC through cua-driver.
 */
export function createComputerService(deps: ComputerDeps): ComputerServiceExt {
  const cfg = resolveConfig(deps.config);
  const personLocale = (): Locale => deps.locale?.() ?? cfg.language;
  const clock = deps.now ?? systemClock;
  const nowMs = () => clock().getTime();
  const iso = () => nowIso(clock);
  const log = deps.log ?? ((m: string) => console.warn(`[computer] ${m}`));
  const launcher = deps.launcher ?? createPlaywrightLauncher();
  const run = deps.run ?? runCommand;
  const processes = deps.processes ?? systemProcessControl(run);
  const leases = new LoginLeases();
  const writers = new KeyedMutex();
  const computers = new Map<string, AgentComputer>();
  const stations = new Map<string, Station>();
  const recheckedAt = new Map<string, number>();

  /** Ends browsers a crashed engine left on this profile, so the launch does not fail on a locked profile. */
  const freeDir = async (dir: string): Promise<void> => {
    await freeProfile(dir, processes, { log });
  };

  let browserInfo: Promise<{ executablePath: string; identity: BrowserIdentity }> | undefined;
  const browser = () => {
    browserInfo ??= (async () => {
      const found = deps.findBrowser ? deps.findBrowser() : findBrowser({ ...defaultDetectEnv(), ...(cfg.browserPath ? { override: cfg.browserPath } : {}) });
      if (!found) throw new Error("no Chrome, Edge or Chromium found: install Google Chrome or Microsoft Edge, or configure the browser path");
      const version = await launcher.version(found.executablePath);
      return {
        executablePath: found.executablePath,
        identity: buildIdentity({
          product: found.product,
          version,
          viewport: cfg.viewport,
          ...(cfg.locale ? { locale: cfg.locale } : {}),
          ...(cfg.timezoneId ? { timezoneId: cfg.timezoneId } : {}),
        }),
      };
    })();
    browserInfo.catch(() => { browserInfo = undefined; });
    return browserInfo;
  };

  const containers = new ContainerBackend({
    run,
    config: cfg.container,
    home: cfg.home,
    idleMs: cfg.idleMs,
    log,
    identity: {
      timezone: cfg.timezoneId ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      locale: cfg.locale ?? Intl.DateTimeFormat().resolvedOptions().locale,
    },
  });

  // ── Logins ────────────────────────────────────────────────────────────────────────────────
  const findLogin = (id: string) => deps.vault.logins().find((l) => l.id === id);

  function setStatus(loginId: string, status: SessionVerdict | Login["status"]): boolean {
    const login = findLogin(loginId);
    if (!login) return false;
    const changed = login.status !== status;
    deps.vault.upsertLogin({ ...login, status, lastCheckedAt: iso() });
    if (changed) deps.events.publish({ type: "login.status", data: { loginId, status } });
    return changed;
  }

  function stationEvent(loginId: string, state: LoginStationState, extra: { viewUrl?: string; status?: string } = {}): void {
    deps.events.publish({ type: "login.station", data: { loginId, state, ...extra } });
  }

  /** The only way a session reaches the vault; the caller must hold the login's writer lock. */
  async function saveSession(login: Login, state: StorageState, holder: string): Promise<void> {
    if (writers.holder(login.id) !== holder) throw new Error(`not the writer for login ${login.id}`);
    const { identity } = await browser();
    const secret: SessionSecret = { storageState: JSON.stringify(state), savedAt: iso(), userAgent: identity.userAgent, source: holder };
    await deps.vault.setSecret(login.id, { ...secret });
    const byAgent = holder.startsWith("agent:");
    deps.audit?.append(byAgent ? holder : actor.user, "login.session.saved", login.id, { source: byAgent ? "agent" : "station", cookies: state.cookies.length });
    setStatus(login.id, "ok");
  }

  async function storedState(login: Login): Promise<StorageState | undefined> {
    return parseSessionSecret(await deps.vault.getSecret(login.id));
  }

  // ── Agent computers ───────────────────────────────────────────────────────────────────────
  /** The registry is the source of truth when there is one: an agent it does not know gets no logins at all. */
  function agentOf(rec: AgentComputer): AgentDefinition | undefined {
    return deps.agents ? deps.agents.get(rec.agentId) : rec.agent;
  }

  async function applyTo(rec: AgentComputer, context: BrowserContext): Promise<{ applied: string[]; missing: string[] }> {
    const all = deps.vault.logins().filter((l) => l.kind === "browser-session");
    const agent = agentOf(rec);
    const permitted = deps.agents && !agent ? [] : permittedLogins(all, rec.agentId, agent);
    const permittedIds = new Set(permitted.map((l) => l.id));
    for (const l of all) {
      if (permittedIds.has(l.id)) continue;
      rec.applied.delete(l.id);
      await clearSiteCookies(context, l.sites);
    }
    // Logins deleted from the vault (or whose sites changed) since they went into this persistent profile.
    const byId = new Map(all.map((l) => [l.id, l]));
    for (const [id, sites] of Object.entries(readLoginRecord(rec.dirs))) {
      const current = byId.get(id);
      if (!current || !permittedIds.has(id) || current.sites.join("\n") !== sites.join("\n")) await clearSiteCookies(context, sites);
    }
    const applied: string[] = [];
    const missing: string[] = [];
    for (const l of permitted) {
      if (!leases.tryLease(l, rec.agentId)) {
        await clearSiteCookies(context, l.sites);
        rec.applied.delete(l.id);
        missing.push(l.id);
        continue;
      }
      const state = l.status === "ok" ? await storedState(l) : undefined;
      const scoped = state ? filterState(state, l.sites) : undefined;
      if (!scoped || (scoped.cookies.length === 0 && scoped.origins.length === 0)) {
        leases.release(l.id, rec.agentId);
        missing.push(l.id);
        continue;
      }
      await injectState(context, scoped);
      rec.applied.set(l.id, scoped);
      applied.push(l.id);
    }
    const record: LoginRecord = Object.fromEntries(permitted.filter((l) => applied.includes(l.id)).map((l) => [l.id, l.sites]));
    mkdirSync(rec.dirs.root, { recursive: true });
    writeFileSync(loginRecordFile(rec.dirs), JSON.stringify(record));
    rec.lastApply = { applied, missing };
    return rec.lastApply;
  }

  /** A refreshed session in an agent's browser goes back to the vault, but never a logged-out or older one. */
  async function writeBack(rec: AgentComputer, context: BrowserContext): Promise<void> {
    if (!cfg.writeBack || rec.applied.size === 0) return;
    const current = await captureState(context);
    const nowSec = nowMs() / 1000;
    for (const [loginId, stored] of rec.applied) {
      const login = findLogin(loginId);
      if (!login || login.status !== "ok") continue;
      const fresh = filterState(current, login.sites);
      if (staticVerdict(fresh, login.sites, nowSec) !== "ok") continue;
      if (sameSession(fresh, stored, login.sites)) continue;
      if (latestExpiry(fresh, login.sites, nowSec) < latestExpiry(stored, login.sites, nowSec)) continue;
      const holder = actor.agent(rec.agentId);
      if (!writers.tryLock(loginId, holder)) continue;
      try {
        await saveSession(login, fresh, holder);
        rec.applied.set(loginId, fresh);
      } finally {
        writers.unlock(loginId, holder);
      }
    }
  }

  /**
   * Agent site policy for navigations a page starts itself (clicks, redirects). Routing turns off Playwright's
   * HTTP cache, so the route is only installed while the agent has allow or block lists.
   */
  async function syncSitePolicy(rec: AgentComputer, context: BrowserContext, access: Pick<AgentAccess, "sitesAllowed" | "sitesBlocked"> | undefined): Promise<void> {
    const needed = access !== undefined && (access.sitesAllowed.length > 0 || access.sitesBlocked.length > 0);
    rec.siteAccess = needed ? access : undefined;
    if (needed && !rec.siteRoute) {
      const handler: RouteHandler = (route, request) => {
        const current = rec.siteAccess;
        if (!current || !request.isNavigationRequest()) return route.fallback();
        return checkSite(request.url(), current).ok ? route.fallback() : route.abort("blockedbyclient");
      };
      rec.siteRoute = handler;
      await context.route(ALL_REQUESTS, handler);
    } else if (!needed && rec.siteRoute) {
      const handler = rec.siteRoute;
      rec.siteRoute = undefined;
      await context.unroute(ALL_REQUESTS, handler);
    }
  }

  function sessionOf(rec: AgentComputer): ComputerSession {
    const s: ComputerSession = {
      id: rec.sessionId,
      agentId: rec.agentId,
      kind: rec.kind,
      state: rec.slot.state,
      startedAt: rec.slot.startedAt !== undefined ? new Date(rec.slot.startedAt).toISOString() : rec.createdAt,
      viewUrl: cfg.viewUrl(rec.agentId),
    };
    if (rec.slot.cdpUrl) s.cdpUrl = rec.slot.cdpUrl;
    return s;
  }

  function computer(agentId: string, agent?: AgentDefinition): AgentComputer {
    let rec = computers.get(agentId);
    if (!rec) {
      const dirs = agentDirs(cfg.home, agentId);
      const created: AgentComputer = {
        agentId,
        sessionId: newId("cmp"),
        createdAt: iso(),
        dirs,
        applied: new Map(),
        lastApply: { applied: [], missing: [] },
        kind: "browser-profile",
        slot: undefined as unknown as BrowserSlot,
      };
      created.slot = new BrowserSlot({
        key: agentId,
        profileDir: dirs.profile,
        headless: cfg.headless,
        exposeCdp: cfg.exposeCdp,
        idleMs: cfg.idleMs,
        launcher,
        browser,
        now: nowMs,
        log,
        beforeLaunch: () => freeDir(dirs.profile),
        onLaunched: async (context) => {
          mkdirSync(dirs.workspace, { recursive: true });
          created.applied.clear();
          created.siteRoute = undefined;
          await syncSitePolicy(created, context, agentOf(created)?.access);
          try {
            await applyTo(created, context);
          } catch (err) {
            log(`applying logins for ${agentId} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        },
        beforeClose: (context) => writeBack(created, context),
        onClosed: () => {
          leases.releaseAll(agentId);
          created.applied.clear();
          created.siteRoute = undefined;
        },
        onState: () => deps.events.publish({ type: "computer.session", agentId, data: sessionOf(created) }),
      });
      rec = created;
      computers.set(agentId, rec);
    }
    if (agent) rec.agent = agent;
    return rec;
  }

  /** The record of an agent that exists; an agent the registry does not know gets no computer (404). */
  function known(agentId: string): AgentComputer {
    const rec = computers.get(agentId);
    if (rec) return rec;
    if (deps.agents && !deps.agents.get(agentId)) throw new ServiceError("unknown-agent", 404, `unknown agent ${agentId}`);
    return computer(agentId);
  }

  async function acquire(agentId: string): Promise<ComputerSession> {
    const rec = known(agentId);
    if (cfg.container.enabled && (await containers.available())) {
      await containers.ensure(agentId, rec.dirs);
      rec.kind = "container";
    }
    await rec.slot.ensure();
    return sessionOf(rec);
  }

  async function release(agentId: string): Promise<void> {
    const rec = computers.get(agentId);
    host.release(agentId);
    hostApprovals.delete(agentId);
    if (!rec) return;
    await rec.slot.close("release");
    leases.releaseAll(agentId);
    if (rec.kind === "container") await containers.stop(agentId).catch((err: unknown) => log(`container stop failed: ${String(err)}`));
    computers.delete(agentId);
  }

  // ── Session check ─────────────────────────────────────────────────────────────────────────
  async function liveVerdict(login: Login, state: StorageState): Promise<SessionVerdict | undefined> {
    const target = liveCheckTarget(login);
    if (!target) return undefined;
    const { executablePath, identity } = await browser();
    const dir = stationDir(cfg.home, `check_${login.id}`);
    await freeDir(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    const b = await launcher.launch({ userDataDir: dir, executablePath, headless: true, identity, exposeCdp: false });
    try {
      await injectState(b.context, filterState(state, login.sites));
      const page = b.context.pages()[0] ?? (await b.context.newPage());
      try {
        await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch {
        return undefined;
      }
      if (target.selector) {
        return await page.locator(target.selector).first().waitFor({ state: "visible", timeout: 15_000 }).then(
          () => "ok" as const,
          (err: unknown) => {
            if (err instanceof Error && err.name === "TimeoutError") return "expired" as const;
            log(`session check for ${login.id}: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          },
        );
      }
      const password = await page.locator("input[type=password]:visible").count().catch(() => 0);
      return looksLikeLoginWall(page.url(), password > 0) ? "expired" : "ok";
    } finally {
      await b.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  /** One live check per login at a time: they share the login's check profile. */
  const liveChecks = new Map<string, Promise<SessionVerdict | undefined>>();
  function liveVerdictOnce(login: Login, state: StorageState): Promise<SessionVerdict | undefined> {
    let p = liveChecks.get(login.id);
    if (!p) {
      p = liveVerdict(login, state).catch(() => undefined).finally(() => liveChecks.delete(login.id));
      liveChecks.set(login.id, p);
    }
    return p;
  }

  async function checkLogin(login: Login, live: boolean): Promise<LoginCheckResult> {
    const state = await storedState(login);
    let verdict: Login["status"] = staticVerdict(state, login.sites, nowMs() / 1000);
    if (verdict === "ok" && live && state) verdict = (await liveVerdictOnce(login, state)) ?? verdict;
    const changed = setStatus(login.id, verdict);
    return { loginId: login.id, status: verdict, changed };
  }

  async function checkLogins(opts: { live?: boolean; signal?: AbortSignal } = {}): Promise<LoginCheckResult[]> {
    const out: LoginCheckResult[] = [];
    for (const login of deps.vault.logins()) {
      if (opts.signal?.aborted) break;
      if (login.kind !== "browser-session" || stations.has(login.id)) continue;
      out.push(await checkLogin(login, opts.live ?? (cfg.liveSessionCheck || hasExplicitCheck(login))));
    }
    return out;
  }

  function routineResult(results: LoginCheckResult[]): RoutineResult {
    const changed = results.filter((r) => r.changed);
    if (changed.length === 0) return { nothing: true, important: false, needsYou: false };
    const label = (id: string) => findLogin(id)?.label ?? id;
    const lost = changed.filter((r) => r.status !== "ok");
    const summary = lost.length > 0
      ? t(personLocale(), "checkLogins.needsYou", { list: lost.map((r) => label(r.loginId)).join(", ") })
      : t(personLocale(), "checkLogins.changed", { list: changed.map((r) => `${label(r.loginId)} (${r.status})`).join(", ") });
    return { nothing: false, important: false, needsYou: lost.length > 0, summary };
  }

  /** An agent landed on a login page of a site it has a session for: re-check that login once in a while. */
  function suspectLogout(rec: AgentComputer, url: string): void {
    let pageHost: string;
    try {
      pageHost = new URL(url).hostname;
    } catch {
      return;
    }
    for (const loginId of rec.applied.keys()) {
      const login = findLogin(loginId);
      if (!login || !login.sites.some((s) => hostMatches(pageHost, s))) continue;
      if (!cfg.liveSessionCheck && !hasExplicitCheck(login)) continue;
      const last = recheckedAt.get(loginId) ?? 0;
      if (nowMs() - last < RECHECK_DEBOUNCE_MS) continue;
      recheckedAt.set(loginId, nowMs());
      void checkLogin(login, true).catch((err: unknown) => log(`session check for ${loginId} failed: ${String(err)}`));
    }
  }

  // ── Login station ─────────────────────────────────────────────────────────────────────────
  async function finishStation(loginId: string, save: boolean): Promise<{ saved: boolean; status: Login["status"] }> {
    const st = stations.get(loginId);
    if (!st) return { saved: false, status: findLogin(loginId)?.status ?? "needs-login" };
    st.finishing ??= (async () => {
      if (st.poll) clearInterval(st.poll);
      if (st.timeout) clearTimeout(st.timeout);
      let state = st.latest;
      const ctx = st.slot.context;
      if (ctx) state = await captureState(ctx).catch(() => state);
      await st.slot.close("release");
      let saved = false;
      try {
        const login = findLogin(loginId) ?? st.login;
        if (save && state) {
          const scoped = filterState(state, login.sites);
          const changed = !st.initial || !sameSession(scoped, st.initial, login.sites);
          if (changed && staticVerdict(scoped, login.sites, nowMs() / 1000) === "ok") {
            await saveSession(login, scoped, STATION_WRITER);
            saved = true;
          }
        }
      } finally {
        writers.unlock(loginId, STATION_WRITER);
        stations.delete(loginId);
        try {
          rmSync(st.slot.profileDir, { recursive: true, force: true, maxRetries: 5 });
        } catch (err) {
          log(`could not remove the login station profile for ${loginId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const status = findLogin(loginId)?.status ?? "needs-login";
      stationEvent(loginId, saved ? "saved" : save ? "failed" : "cancelled", { status });
      return { saved, status };
    })();
    return st.finishing;
  }

  const opening = new Map<string, Promise<{ viewUrl: string }>>();

  async function startLoginStation(loginId: string): Promise<{ viewUrl: string }> {
    const login = findLogin(loginId);
    if (!login) throw new ServiceError("unknown-login", 404, `unknown login ${loginId}`);
    if (login.kind !== "browser-session") {
      throw new ServiceError("not-a-browser-session", 400, `login ${loginId} is ${login.kind}: it is connected through OAuth/API, not a browser session`);
    }
    if (login.sites.length === 0) throw new ServiceError("login-without-sites", 400, `login ${loginId} has no sites: add the site(s) the session belongs to first`);
    const existing = stations.get(loginId);
    if (existing && !existing.finishing) return { viewUrl: cfg.stationViewUrl(loginId) };
    let p = opening.get(loginId);
    if (!p) {
      p = openStation(login).finally(() => opening.delete(loginId));
      opening.set(loginId, p);
    }
    return p;
  }

  async function openStation(login: Login): Promise<{ viewUrl: string }> {
    const loginId = login.id;
    const existing = stations.get(loginId);
    if (existing?.finishing) await existing.finishing.catch(() => undefined);
    await writers.lock(loginId, STATION_WRITER, AbortSignal.timeout(30_000));
    const dir = stationDir(cfg.home, loginId);
    try {
      await freeDir(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (err) {
      writers.unlock(loginId, STATION_WRITER);
      stationEvent(loginId, "failed", { status: login.status });
      throw err;
    }
    const st: Station = { login, slot: undefined as unknown as BrowserSlot };
    st.slot = new BrowserSlot({
      key: `station:${loginId}`,
      profileDir: dir,
      headless: false,
      exposeCdp: false,
      idleMs: 0,
      launcher,
      browser,
      now: nowMs,
      log,
      onLaunched: async (context) => {
        const stored = await storedState(login);
        if (stored) {
          st.initial = filterState(stored, login.sites);
          await injectState(context, st.initial);
        }
        const snap = () => void captureState(context).then((s) => { st.latest = s; }, () => {});
        const watch = (p: Page) => {
          p.on("load", snap);
          p.on("close", snap);
        };
        context.pages().forEach(watch);
        context.on("page", watch);
        const page = context.pages()[0] ?? (await context.newPage());
        const site = login.sites[0];
        if (site) void page.goto(siteUrl(site)).catch(() => {});
      },
      onClosed: (reason) => {
        if (reason === "crash") void finishStation(loginId, true);
      },
    });
    stations.set(loginId, st);
    try {
      await st.slot.ensure();
    } catch (err) {
      stations.delete(loginId);
      writers.unlock(loginId, STATION_WRITER);
      stationEvent(loginId, "failed", { status: login.status });
      throw err;
    }
    // The window can be closed at any moment, after which the browser is gone: keep a recent copy.
    st.poll = setInterval(() => {
      const ctx = st.slot.context;
      if (ctx) void captureState(ctx).then((s) => { st.latest = s; }, () => {});
    }, cfg.stationPollMs);
    st.poll.unref?.();
    st.timeout = setTimeout(() => void finishStation(loginId, true), cfg.stationTimeoutMs);
    st.timeout.unref?.();
    const viewUrl = cfg.stationViewUrl(loginId);
    stationEvent(loginId, "open", { viewUrl });
    return { viewUrl };
  }

  // ── Host control ──────────────────────────────────────────────────────────────────────────
  const driverFactory: HostDriverFactory | null = deps.hostDriver !== undefined
    ? deps.hostDriver
    : (() => {
        const bin = findCuaDriver();
        return bin ? cuaHostDriverFactory(bin) : null;
      })();
  let driver: Promise<HostDriver> | undefined;
  let liveDriver: HostDriver | undefined;
  const hostDriver = (): Promise<HostDriver> => {
    if (!driverFactory) return Promise.reject(new Error("host control is not available: cua-driver is not installed"));
    // A driver that died (daemon or proxy exited) is replaced on the next host action, not kept as a permanent failure.
    if (liveDriver?.alive && !liveDriver.alive()) {
      liveDriver.close();
      liveDriver = undefined;
      driver = undefined;
    }
    if (!driver) {
      const p = driverFactory();
      driver = p;
      p.then((d) => { liveDriver = d; }, () => { if (driver === p) driver = undefined; });
    }
    return driver;
  };

  const presence = new PresenceTracker({ now: nowMs });
  const idleProbe = deps.idleProbe !== undefined ? deps.idleProbe : process.platform === "win32" ? windowsIdleProbe() : null;

  /** The host as a ComputerSession (kind "host") while an agent holds it; "stopped" once it no longer does. */
  let hostSession: ComputerSession | undefined;
  const hostSessionOf = (s: HostControl): ComputerSession | undefined =>
    s.agentId
      ? { id: `cmp_host_${s.agentId}`, agentId: s.agentId, kind: "host", state: s.state === "waiting-for-idle" ? "starting" : "busy", startedAt: s.since ?? iso() }
      : undefined;
  const publishHostSession = (s: HostControl) => {
    const next = hostSessionOf(s);
    if (hostSession && hostSession.agentId !== next?.agentId) {
      deps.events.publish({ type: "computer.session", agentId: hostSession.agentId, data: { ...hostSession, state: "stopped" } });
    }
    if (next && JSON.stringify(next) !== JSON.stringify(hostSession)) {
      deps.events.publish({ type: "computer.session", agentId: next.agentId, data: next });
    }
    hostSession = next;
  };

  const { requiredIdleMs, pollMs, holdMs, maxWaitMs } = cfg.host;
  const host = new HostController({
    userIdleMs: async () => {
      // The shell's report can be up to a minute old; a local measurement (when this engine runs in the user's
      // session) is exact, so the smaller of the two wins.
      const shell = presence.idleMs();
      const local = idleProbe ? await idleProbe.idleMs().catch(() => undefined) : undefined;
      if (shell === undefined) return local;
      return local === undefined ? shell : Math.min(shell, local);
    },
    inputBlocked: () => presence.blockedReason(),
    requiredIdleMs,
    pollMs,
    holdMs,
    maxWaitMs,
    now: nowMs,
    onChange: (s) => {
      deps.events.publish({ type: "host.control", ...(s.agentId ? { agentId: s.agentId } : {}), data: s });
      publishHostSession(s);
    },
  });
  /** Approvals granted for host input at "operate-with-approval", by scope. */
  const hostApprovals = new Map<string, { scope: "task" | "always-for-agent"; taskId?: string }>();

  // ── Tools ─────────────────────────────────────────────────────────────────────────────────
  const toolkit: Toolkit = {
    cfg,
    personLocale,
    clock,
    run,
    containers,
    host,
    hostDriver,
    hostAvailable: () => driverFactory !== null,
    hostInputBlocked: () => presence.blockedReason(),
    hostApprovals,
    pendingHostApprovals: new Map(),
    approvals: deps.approvals,
    audit: deps.audit,
    log,
    workspace: (agentId) => {
      const ws = agentDirs(cfg.home, agentId).workspace;
      mkdirSync(ws, { recursive: true });
      return ws;
    },
    dirs: (agentId) => agentDirs(cfg.home, agentId),
    withPage: <T>(ctx: ToolContext, fn: (page: Page) => Promise<T>) => {
      const rec = computer(ctx.agent.id, ctx.agent);
      return rec.slot.run(async (page, context) => {
        await syncSitePolicy(rec, context, ctx.agent.access);
        return fn(page);
      });
    },
    access: (ctx: ToolContext): AgentAccess => ctx.agent.access,
    afterNavigation: (ctx, url, page) => {
      const rec = computers.get(ctx.agent.id);
      if (!rec || rec.applied.size === 0) return;
      void page.locator("input[type=password]:visible").count().then((n) => {
        if (looksLikeLoginWall(url, n > 0)) suspectLogout(rec, url);
      }, () => {});
    },
  };
  const tools = buildTools(toolkit, deps.promptsDir ?? DEFAULT_PROMPTS_DIR);

  deps.scheduler?.registerHandler(JOB_KIND.loginsCheck, async (_job, ctl) => routineResult(await checkLogins({ signal: ctl.signal })));

  function stationSlot(loginId: string): BrowserSlot {
    const st = stations.get(loginId);
    if (!st || st.finishing) throw new ServiceError("no-login-station", 404, `no login station open for ${loginId}`);
    return st.slot;
  }

  return {
    acquire,
    release,
    sessions: () => {
      const list = [...computers.values()].filter((r) => r.slot.state !== "stopped").map(sessionOf);
      const h = hostSessionOf(host.state());
      if (h) list.push(h);
      return list;
    },
    applyLogins: async (agentId) => {
      const rec = known(agentId);
      const context = rec.slot.context;
      if (!context) {
        await rec.slot.ensure();
        return rec.lastApply;
      }
      return applyTo(rec, context);
    },
    startLoginStation,
    finishLoginStation: (loginId) => finishStation(loginId, true),
    cancelLoginStation: async (loginId) => {
      await finishStation(loginId, false);
    },
    screencast: (agentId, signal) => known(agentId).slot.screencast(signal),
    stationScreencast: (loginId, signal) => stationSlot(loginId).screencast(signal),
    hostState: () => host.state(),
    allowHost: (ms) => host.allowNow(ms),
    stopHost: () => host.stop(),
    reportPresence: (p) => presence.report(p),
    tools: () => tools,
    checkLogins,
    workspace: (agentId) => toolkit.workspace(agentId),
    close: async () => {
      for (const loginId of [...stations.keys()]) await finishStation(loginId, true).catch(() => undefined);
      for (const rec of [...computers.values()]) {
        await rec.slot.close("release").catch(() => undefined);
        if (rec.kind === "container") await containers.stop(rec.agentId).catch((err: unknown) => log(`container stop failed: ${String(err)}`));
      }
      containers.dispose();
      computers.clear();
      host.dispose();
      idleProbe?.close();
      if (driver) (await driver.catch(() => undefined))?.close();
    },
  };
}
