import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { newId, nowIso, type AgentAccess, type AgentDefinition, type ComputerSession, type Login, type ToolContext } from "@teambot/contracts";
import { findBrowser } from "./browser/detect.ts";
import { buildIdentity, type BrowserIdentity } from "./browser/identity.ts";
import { createPlaywrightLauncher } from "./browser/launcher.ts";
import { BrowserSlot } from "./browser/slot.ts";
import { resolveConfig } from "./config.ts";
import { ContainerBackend } from "./container/runtime.ts";
import { HostControl } from "./host/control.ts";
import { findCuaDriver } from "./host/cua.ts";
import { cuaHostDriverFactory, type HostDriver, type HostDriverFactory } from "./host/driver.ts";
import { windowsIdleProbe } from "./host/idle.ts";
import { LoginLeases, permittedLogins } from "./logins/access.ts";
import {
  captureState,
  clearSiteCookies,
  filterState,
  injectState,
  latestExpiry,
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
  containerView?: string;
  kind: ComputerSession["kind"];
}

interface Station {
  login: Login;
  slot: BrowserSlot;
  initial?: StorageState;
  latest?: StorageState;
  poll?: ReturnType<typeof setInterval>;
  timeout?: ReturnType<typeof setTimeout>;
  finishing?: Promise<{ saved: boolean; status: string }>;
}

const STATION_WRITER = "station";
const RECHECK_DEBOUNCE_MS = 10 * 60_000;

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
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(`[computer] ${m}`));
  const launcher = deps.launcher ?? createPlaywrightLauncher();
  const run = deps.run ?? runCommand;
  const leases = new LoginLeases();
  const writers = new KeyedMutex();
  const computers = new Map<string, AgentComputer>();
  const stations = new Map<string, Station>();
  const recheckedAt = new Map<string, number>();

  let browserInfo: Promise<{ executablePath: string; identity: BrowserIdentity }> | undefined;
  const browser = () => {
    browserInfo ??= (async () => {
      const found = (deps.findBrowser ?? findBrowser)();
      if (!found) throw new Error("no Chrome, Edge or Chromium found: install Google Chrome or Microsoft Edge, or set TEAMBOT_BROWSER_PATH");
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
    deps.vault.upsertLogin({ ...login, status, lastCheckedAt: nowIso() });
    if (changed) deps.events.publish({ type: "login.status", data: { loginId, status } });
    return changed;
  }

  /** The only way a session reaches the vault; the caller must hold the login's writer lock. */
  async function saveSession(login: Login, state: StorageState, holder: string): Promise<void> {
    if (writers.holder(login.id) !== holder) throw new Error(`not the writer for login ${login.id}`);
    const { identity } = await browser();
    const secret: SessionSecret = { storageState: JSON.stringify(state), savedAt: nowIso(), userAgent: identity.userAgent, source: holder };
    await deps.vault.setSecret(login.id, { ...secret });
    deps.audit?.append(holder.startsWith("agent:") ? holder.slice(6) : "user", "login.session.saved", login.id, { source: holder.startsWith("agent:") ? "agent" : "station", cookies: state.cookies.length });
    setStatus(login.id, "ok");
  }

  async function storedState(login: Login): Promise<StorageState | undefined> {
    return parseSessionSecret(await deps.vault.getSecret(login.id));
  }

  // ── Agent computers ───────────────────────────────────────────────────────────────────────
  function agentOf(agentId: string, agent?: AgentDefinition): AgentDefinition | undefined {
    return agent ?? deps.agents?.get(agentId);
  }

  async function applyTo(rec: AgentComputer, context: BrowserContext): Promise<{ applied: string[]; missing: string[] }> {
    const all = deps.vault.logins().filter((l) => l.kind === "browser-session");
    const agent = agentOf(rec.agentId, rec.agent);
    // An agent the registry does not know gets no logins at all.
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
    const nowSec = now() / 1000;
    for (const [loginId, stored] of rec.applied) {
      const login = findLogin(loginId);
      if (!login || login.status !== "ok") continue;
      const fresh = filterState(current, login.sites);
      if (staticVerdict(fresh, login.sites, nowSec) !== "ok") continue;
      if (sameSession(fresh, stored, login.sites)) continue;
      if (latestExpiry(fresh, login.sites, nowSec) < latestExpiry(stored, login.sites, nowSec)) continue;
      const holder = `agent:${rec.agentId}`;
      if (!writers.tryLock(loginId, holder)) continue;
      try {
        await saveSession(login, fresh, holder);
        rec.applied.set(loginId, fresh);
      } finally {
        writers.unlock(loginId, holder);
      }
    }
  }

  async function installSitePolicy(rec: AgentComputer, context: BrowserContext): Promise<void> {
    await context.route(() => true, (route, request) => {
      const access = agentOf(rec.agentId, rec.agent)?.access;
      if (!access || (access.sitesAllowed.length === 0 && access.sitesBlocked.length === 0) || !request.isNavigationRequest()) {
        return route.fallback();
      }
      return checkSite(request.url(), access).ok ? route.fallback() : route.abort("blockedbyclient");
    });
  }

  function computer(agentId: string, agent?: AgentDefinition): AgentComputer {
    let rec = computers.get(agentId);
    if (!rec) {
      const dirs = agentDirs(cfg.home, agentId);
      const created: AgentComputer = {
        agentId,
        sessionId: newId("cmp"),
        createdAt: nowIso(),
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
        now,
        log,
        onLaunched: async (context) => {
          mkdirSync(dirs.workspace, { recursive: true });
          created.applied.clear();
          await installSitePolicy(created, context);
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
        },
      });
      rec = created;
      computers.set(agentId, rec);
    }
    if (agent) rec.agent = agent;
    return rec;
  }

  function sessionOf(rec: AgentComputer): ComputerSession {
    const s: ComputerSession = {
      id: rec.sessionId,
      agentId: rec.agentId,
      kind: rec.kind,
      state: rec.slot.state,
      startedAt: rec.slot.startedAt !== undefined ? new Date(rec.slot.startedAt).toISOString() : rec.createdAt,
    };
    if (rec.slot.cdpUrl) s.cdpUrl = rec.slot.cdpUrl;
    s.viewUrl = rec.containerView ?? cfg.viewUrl(rec.agentId);
    return s;
  }

  async function acquire(agentId: string, agent?: AgentDefinition): Promise<ComputerSession> {
    const rec = computer(agentId, agent);
    if (cfg.container.enabled && (await containers.available())) {
      const { viewUrl } = await containers.ensure(agentId, rec.dirs);
      rec.kind = "container";
      if (viewUrl) rec.containerView = viewUrl;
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
    const site = login.sites[0];
    if (!site) return undefined;
    const { executablePath, identity } = await browser();
    const dir = stationDir(cfg.home, `check_${login.id}`);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    const b = await launcher.launch({ userDataDir: dir, executablePath, headless: true, identity, exposeCdp: false });
    try {
      await injectState(b.context, filterState(state, login.sites));
      const page = b.context.pages()[0] ?? (await b.context.newPage());
      await page.goto(siteUrl(site), { waitUntil: "domcontentloaded", timeout: 30_000 });
      const password = await page.locator("input[type=password]:visible").count().catch(() => 0);
      return looksLikeLoginWall(page.url(), password > 0) ? "expired" : "ok";
    } catch {
      return undefined;
    } finally {
      await b.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  async function checkLogin(login: Login, live: boolean): Promise<LoginCheckResult> {
    const state = await storedState(login);
    let verdict = staticVerdict(state, login.sites, now() / 1000);
    if (verdict === "ok" && live && state) verdict = (await liveVerdict(login, state).catch(() => undefined)) ?? verdict;
    const changed = setStatus(login.id, verdict);
    return { loginId: login.id, status: verdict, changed };
  }

  async function checkLogins(opts: { live?: boolean } = {}): Promise<LoginCheckResult[]> {
    const out: LoginCheckResult[] = [];
    for (const login of deps.vault.logins()) {
      if (login.kind !== "browser-session" || stations.has(login.id)) continue;
      out.push(await checkLogin(login, opts.live ?? cfg.liveSessionCheck));
    }
    return out;
  }

  /** An agent landed on a login page of a site it has a session for: re-check that login once in a while. */
  function suspectLogout(rec: AgentComputer, url: string): void {
    if (!cfg.liveSessionCheck) return;
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      return;
    }
    for (const loginId of rec.applied.keys()) {
      const login = findLogin(loginId);
      if (!login || !login.sites.some((s) => hostMatches(host, s))) continue;
      const last = recheckedAt.get(loginId) ?? 0;
      if (now() - last < RECHECK_DEBOUNCE_MS) continue;
      recheckedAt.set(loginId, now());
      void checkLogin(login, true).catch((err: unknown) => log(`session check for ${loginId} failed: ${String(err)}`));
    }
  }

  // ── Login station ─────────────────────────────────────────────────────────────────────────
  async function finishStation(loginId: string, save: boolean): Promise<{ saved: boolean; status: string }> {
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
          if (changed && staticVerdict(scoped, login.sites, now() / 1000) === "ok") {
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
      return { saved, status: findLogin(loginId)?.status ?? "needs-login" };
    })();
    return st.finishing;
  }

  const opening = new Map<string, Promise<{ viewUrl: string }>>();

  async function startLoginStation(loginId: string): Promise<{ viewUrl: string }> {
    const login = findLogin(loginId);
    if (!login) throw new Error(`unknown login ${loginId}`);
    if (login.kind !== "browser-session") throw new Error(`login ${loginId} is ${login.kind}: it is connected through OAuth/API, not a browser session`);
    if (login.sites.length === 0) throw new Error(`login ${loginId} has no sites: add the site(s) the session belongs to first`);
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
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (err) {
      writers.unlock(loginId, STATION_WRITER);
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
      now,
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
    return { viewUrl: cfg.stationViewUrl(loginId) };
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
  const host = new HostControl({
    userIdleMs: deps.userIdleMs ?? windowsIdleProbe(run),
    ...cfg.host,
    now,
  });
  /** Approvals granted for host input at "operate-with-approval", by scope. */
  const hostApprovals = new Map<string, { scope: "task" | "always-for-agent"; taskId?: string }>();

  // ── Tools ─────────────────────────────────────────────────────────────────────────────────
  const toolkit: Toolkit = {
    cfg,
    run,
    containers,
    host,
    hostDriver,
    hostAvailable: () => driverFactory !== null,
    hostApprovals,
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
      return rec.slot.run((page) => fn(page));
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

  deps.scheduler?.registerHandler("computer.check-logins", async () => checkLogins());

  function stationSlot(loginId: string): BrowserSlot {
    const st = stations.get(loginId);
    if (!st) throw new Error(`no login station open for ${loginId}`);
    return st.slot;
  }

  return {
    acquire: (agentId) => acquire(agentId),
    release,
    sessions: () => {
      const list = [...computers.values()].filter((r) => r.slot.state !== "stopped").map(sessionOf);
      const h = host.state();
      if (h.agentId) {
        list.push({
          id: `cmp_host_${h.agentId}`,
          agentId: h.agentId,
          kind: "host",
          state: h.state === "waiting-for-idle" ? "starting" : "busy",
          startedAt: h.since ?? nowIso(),
        });
      }
      return list;
    },
    applyLogins: async (agentId) => {
      const rec = computer(agentId);
      const context = rec.slot.context;
      if (!context) {
        await rec.slot.ensure();
        return rec.lastApply;
      }
      return applyTo(rec, context);
    },
    startLoginStation,
    tools: () => tools,
    screencast: (agentId) => computer(agentId).slot.screencast(),
    stationScreencast: (loginId) => stationSlot(loginId).screencast(),
    finishLoginStation: (loginId) => finishStation(loginId, true),
    cancelLoginStation: async (loginId) => {
      await finishStation(loginId, false);
    },
    checkLogins,
    hostState: () => host.state(),
    allowHost: (ms) => host.allowNow(ms),
    stopHost: () => host.stop(),
    workspace: (agentId) => toolkit.workspace(agentId),
    close: async () => {
      for (const loginId of [...stations.keys()]) await finishStation(loginId, true).catch(() => undefined);
      for (const rec of [...computers.values()]) {
        await rec.slot.close("release").catch(() => undefined);
        if (rec.kind === "container") await containers.stop(rec.agentId).catch((err: unknown) => log(`container stop failed: ${String(err)}`));
      }
      containers.dispose();
      computers.clear();
      host.stop();
      if (driver) (await driver.catch(() => undefined))?.close();
    },
  };
}
