import crypto from 'node:crypto';
import path from 'node:path';
import type { Agent, Ctx, User } from '../../core/types.js';
import { now } from '../../core/db.js';
import { HttpError } from '../../core/http.js';
import { siteOf } from '../../../shared/computers.js';
import { checkUrl, type UrlPolicy } from './policy.js';
import { navigationViolation, type BrowserSession } from './browser.js';
import type { BrowserProfile, ComputerService } from './service.js';

/**
 * "Mijn logins voor al je bots". The owner (26 nov 2026): "Heeft niet elke bot een eigen echte pc? Die moeten de pc
 * kunnen bedienen zonder dat ik er last van heb, eventueel allemaal tegelijk, maar wel met MIJN logins."
 *
 * Every bot keeps its own invisible browser profile (so they all work at the same time, no lease between them). The
 * owner has one extra TeamBot browser profile of his own, the login profile, that only he uses: he opens it as a
 * window (desktop app) or in the live view and signs in to Google, shops and so on, like in a normal browser. Its
 * cookies and local storage are captured, kept encrypted (ctx.secrets.encrypt), and copied into the browser of each
 * of his bots that has "Gebruik mijn logins" on: when that browser starts, and whenever the login profile changes.
 *
 * Merge rule: a cookie of the login profile wins for the same name/domain/path, the bot's other cookies stay. A cookie
 * the login profile did not change since it was last copied into a bot is not copied again (the site may have renewed
 * it in the bot; the old value would log the bot out), nor when the bot lost it since (logged out of that site in the
 * bot), except a session cookie, which a restart of the bot's browser drops. A cookie that came from the login
 * profile and is gone there (the owner logged out of that site, "Alles wissen") is removed from the bot as well.
 *
 * Never: the real Chrome profile of the owner (locked, app-bound encryption); a bot of a member on a shared server; a
 * shared browser profile (lease, maybe a room); cookie values in logs, audit, API answers, events or exports. No bot
 * ever drives the login profile: it has no row in browser_profiles, so no bot can be given it.
 */

/** A cookie as Playwright gives it and takes it back. */
export interface LoginCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** unix seconds; -1 = a session cookie */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
  partitionKey?: string;
}

export interface LoginOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

/** What the login profile is signed in with (stored encrypted). */
export interface LoginState {
  cookies: LoginCookie[];
  origins: LoginOrigin[];
}

/** What has been copied into one bot profile: a short hash of each value, never the value. */
export interface AppliedState {
  cookies: Record<string, string>;
  storage: Record<string, string>;
}

const MAX_COOKIES = 3000;
const MAX_ORIGINS = 200;
const MAX_ITEMS = 200;
const MAX_VALUE = 100_000;
/** How often the open login profile is read while the owner signs in. */
const CAPTURE_MS = 15_000;

export const cookieKey = (c: Pick<LoginCookie, 'name' | 'domain' | 'path'> & { partitionKey?: string }) =>
  [c.name, String(c.domain || '').toLowerCase(), c.path || '/', c.partitionKey || ''].join('\u0000');
export const valueHash = (v: string) => crypto.createHash('sha256').update(String(v)).digest('base64url').slice(0, 22);
const storageKey = (origin: string, name: string) => origin + '\u0000' + name;

/** A cookie from Playwright, cleaned (only the fields addCookies takes back). */
export function cleanCookie(c: any): LoginCookie | null {
  if (!c || typeof c.name !== 'string' || typeof c.domain !== 'string' || !c.domain) return null;
  const v = String(c.value ?? '');
  if (v.length > MAX_VALUE) return null;
  const out: LoginCookie = {
    name: c.name,
    value: v,
    domain: c.domain,
    path: typeof c.path === 'string' && c.path ? c.path : '/',
    expires: typeof c.expires === 'number' && c.expires > 0 ? c.expires : -1,
    httpOnly: !!c.httpOnly,
    secure: !!c.secure,
    sameSite: c.sameSite === 'Strict' || c.sameSite === 'None' ? c.sameSite : 'Lax',
  };
  if (typeof c.partitionKey === 'string' && c.partitionKey) out.partitionKey = c.partitionKey;
  return out;
}

const alive = (c: LoginCookie, nowSec: number) => c.expires === -1 || c.expires > nowSec;

/**
 * What to change in a bot's browser so it has the owner's logins (pure; see the merge rule at the top).
 * `applied` = what was copied before (key -> hash of the value). Returns the cookies to add, the cookies to remove
 * (taken from the bot's own list, so their exact properties), and the new `applied`.
 */
export function planCookieSync(login: LoginCookie[], bot: LoginCookie[], applied: Record<string, string>, nowSec = Date.now() / 1000) {
  const botByKey = new Map(bot.map((c) => [cookieKey(c), c]));
  const next: Record<string, string> = {};
  const add: LoginCookie[] = [];
  for (const c of login) {
    if (!alive(c, nowSec)) continue;
    const k = cookieKey(c);
    const h = valueHash(c.value);
    next[k] = h;
    const mine = botByKey.get(k);
    if (applied[k] === h) {
      // unchanged in the login profile since the last copy, and the bot still has it (maybe renewed by the site): keep
      if (mine) continue;
      // the bot lost a lasting cookie since then (the site or the owner logged this bot out there): respect that; a
      // session cookie is simply gone after a restart of the bot's browser and comes back
      if (c.expires !== -1) continue;
    }
    if (mine && mine.value === c.value && mine.expires === c.expires) continue;
    add.push(c);
  }
  // came from the login profile, gone there now: gone in the bot too (only those; the bot's own cookies stay)
  const remove = Object.keys(applied)
    .filter((k) => !(k in next) && botByKey.has(k))
    .map((k) => botByKey.get(k)!);
  return { add, remove, applied: next };
}

/** Local storage items to put into a bot profile (changed or new since the last copy), per origin (pure). */
export function planStorageSync(origins: LoginOrigin[], applied: Record<string, string>) {
  const next: Record<string, string> = {};
  const pending: { origin: string; items: [string, string][] }[] = [];
  for (const o of origins) {
    const items: [string, string][] = [];
    for (const it of o.localStorage) {
      const k = storageKey(o.origin, it.name);
      const h = valueHash(it.value);
      next[k] = h;
      if (applied[k] !== h) items.push([it.name, it.value]);
    }
    if (items.length) pending.push({ origin: o.origin, items });
  }
  return { pending, applied: next };
}

/**
 * A fresh capture of the login profile on top of what was stored: the cookies are the browser's own list (it got the
 * stored ones back when it started, so nothing is lost when Chrome drops session cookies on restart); local storage of
 * the pages open now replaces that origin, an origin seen before stays as long as its site still has cookies.
 */
export function mergeCaptured(prev: LoginState | null, cookies: LoginCookie[], seen: LoginOrigin[]): LoginState {
  const nowSec = Date.now() / 1000;
  const list = cookies.filter((c) => alive(c, nowSec)).slice(0, MAX_COOKIES);
  const sites = new Set(list.map((c) => siteOf(c.domain)).filter(Boolean) as string[]);
  const byOrigin = new Map<string, LoginOrigin>();
  for (const o of prev?.origins || []) {
    const s = siteOf(o.origin);
    if (s && sites.has(s)) byOrigin.set(o.origin, o);
  }
  for (const o of seen) {
    if (o.localStorage.length) byOrigin.set(o.origin, o);
    else byOrigin.delete(o.origin);
  }
  return { cookies: list, origins: [...byOrigin.values()].slice(0, MAX_ORIGINS) };
}

/** Same content, regardless of order (to tell whether a capture changed anything). */
function digest(s: LoginState | null): string {
  if (!s) return '';
  const c = s.cookies.map((x) => `${cookieKey(x)}=${valueHash(x.value)}@${x.expires}`).sort();
  const o = s.origins.flatMap((x) => x.localStorage.map((i) => `${storageKey(x.origin, i.name)}=${valueHash(i.value)}`)).sort();
  return valueHash(JSON.stringify([c, o]));
}

/** The sites of a state with the number of cookies ("ingelogd bij"). Only domains, never a value. */
export function sitesOf(s: LoginState | null): { site: string; cookies: number }[] {
  const counts = new Map<string, number>();
  for (const c of s?.cookies || []) {
    const site = siteOf(c.domain);
    if (site) counts.set(site, (counts.get(site) || 0) + 1);
  }
  return [...counts.entries()].map(([site, cookies]) => ({ site, cookies })).sort((a, b) => a.site.localeCompare(b.site));
}

/** The minimal part of a browser session the sync uses (a real BrowserSession, or a stand-in in tests). */
type SyncTarget = Pick<BrowserSession, 'context'> & Partial<Pick<BrowserSession, 'active' | 'setActive' | 'opts' | 'closed'>>;

/** All at once; if the browser refuses one (an odd cookie), the others one by one, so one never blocks the rest. */
async function addCookies(context: { addCookies(c: any[]): Promise<void> }, list: LoginCookie[]) {
  if (!list.length) return;
  try {
    await context.addCookies(list);
  } catch {
    for (const c of list) await context.addCookies([c]).catch(() => {});
  }
}

const OPEN_POLICY: UrlPolicy = { allow: [], deny: [], allowPrivate: false };

export class LoginShare {
  /** what each running bot browser got last ("<stamp>" or "off"); a new browser has none, so it is synced at start */
  private marks = new WeakMap<object, string>();
  /** one sync per bot profile at a time */
  private locks = new Map<string, Promise<unknown>>();
  private timers = new Map<string, ReturnType<typeof setInterval>>();
  private changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** login sessions TeamBot closes itself (no re-read after the close) */
  private quiet = new Set<string>();
  private rereading = new Set<string>();
  /** TeamBot is shutting down: no re-read of a login profile that closes now */
  private stopped = false;
  private cache = new Map<string, { stamp: string; state: LoginState | null; digest: string }>();

  constructor(
    private ctx: Ctx,
    private svc: ComputerService,
  ) {}

  // ---------------- who ----------------

  /** Only the owner of this computer has a login profile (never a member of a shared server). */
  allowed(u: Pick<User, 'role'> | null | undefined): boolean {
    return u?.role === 'owner';
  }

  /**
   * Whether this bot gets the owner's logins: its owner is the owner of this computer, it has its own browser
   * ("Eigen browser" or "Mijn bureaublad") in its own (not a shared) profile, it is not a run for a team member, and
   * "Gebruik mijn logins" is on (default on).
   */
  enabledFor(agent: Agent, profile?: BrowserProfile | null): boolean {
    if (agent.settings?.sharedRun) return false;
    if (!this.allowed(this.ctx.store.user(agent.user_id))) return false;
    const cfg = this.svc.config(agent);
    if (cfg.mode !== 'browser' && cfg.mode !== 'host') return false;
    if (cfg.use_logins === false) return false;
    const p = profile === undefined ? this.svc.findProfile(agent, cfg) : profile;
    return !p || (!p.shared && p.agent_id === agent.id);
  }

  // ---------------- the login profile ----------------

  key(userId: string) {
    return 'logins:' + userId;
  }

  profileId(userId: string) {
    return 'logins-' + userId.replace(/[^a-zA-Z0-9_-]/g, '');
  }

  dir(userId: string) {
    return path.join(this.svc.base, 'profiles', this.profileId(userId));
  }

  isLoginSession(s: { opts: { key: string } }) {
    return s.opts.key.startsWith('logins:');
  }

  session(userId: string): BrowserSession | null {
    return this.svc.browsers.get(this.key(userId));
  }

  /** Never closed to make room or for being idle while the owner has it open as a window or watches it. */
  isBusy(s: BrowserSession) {
    return this.isLoginSession(s) && !s.closed && (s.viewers.size > 0 || (s.headed && s.pages().length > 0));
  }

  private sessionOpts(userId: string, headed: boolean) {
    return {
      key: this.key(userId),
      userId,
      profileId: this.profileId(userId),
      profileDir: this.dir(userId),
      // the owner browses here himself: the same SSRF and network checks as everywhere, no bot allowlist
      policy: () => OPEN_POLICY,
      upstream: () => null,
      headed,
      onChange: () => this.soon(userId),
      title: 'TeamBot — Mijn logins',
    };
  }

  /** Start (or show) the login profile. `visible`: a window on the desktop (desktop app, owner only). */
  async open(u: User, o: { visible: boolean; url?: string }): Promise<{ visible: boolean }> {
    if (!this.allowed(u)) throw new HttpError(403, 'Alleen de eigenaar van deze computer heeft “Mijn logins”.');
    let target: string | null = null;
    if (o.url) {
      const r = await checkUrl(o.url, OPEN_POLICY, { navigation: true });
      if (!r.ok) throw new HttpError(400, r.reason || 'Dit adres kan niet');
      target = r.url!.href;
    }
    const caps = await this.svc.caps();
    if (caps.caps.browser.status !== 'available') throw new HttpError(400, `Geen browser beschikbaar op dit apparaat: ${caps.caps.browser.detail}`);
    const visible = o.visible && caps.caps.visible.status === 'available';
    let s = this.session(u.id);
    if (s && visible && !s.headed) {
      // same profile as a window: read it first, and no invisible re-read when the headless one closes
      await this.capture(u.id).catch(() => {});
      this.quiet.add(u.id);
      s = await this.svc.browsers.relaunch(s.key, true);
      await this.restore(u.id, s);
    }
    if (!s) s = await this.launch(u.id, visible);
    s.limits.idleMs = 15 * 60_000;
    if (target) {
      const page = s.active && !s.active.isClosed() ? s.active : await s.context.newPage();
      await page.goto(target, { waitUntil: 'domcontentloaded' }).catch(() => {});
      if (s.headed) await page.bringToFront().catch(() => {});
    }
    this.watch(u.id);
    this.ctx.audit(u.id, 'browser.logins_opened', { visible: s.headed });
    this.emit(u.id);
    return { visible: s.headed };
  }

  /** Launch the login profile and give it back what was stored (Chrome forgets session cookies when it restarts). */
  private async launch(userId: string, headed: boolean): Promise<BrowserSession> {
    let s: BrowserSession;
    try {
      s = await this.svc.browsers.ensure(this.sessionOpts(userId, headed));
    } catch (e: any) {
      throw new HttpError(400, String(e?.message || e));
    }
    await this.restore(userId, s);
    return s;
  }

  private async restore(userId: string, s: BrowserSession) {
    const nowSec = Date.now() / 1000;
    const back = (this.state(userId)?.cookies || []).filter((c) => alive(c, nowSec));
    await addCookies(s.context, back);
  }

  /** Capture now and close the login profile ("Klaar"). */
  async done(u: User) {
    if (!this.allowed(u)) throw new HttpError(403, 'Alleen de eigenaar van deze computer heeft “Mijn logins”.');
    const s = this.session(u.id);
    if (s) {
      await this.capture(u.id);
      this.quiet.add(u.id);
      await this.svc.browsers.close(s.key);
    }
    return this.view(u);
  }

  /** While the login profile runs: read it every few seconds, and soon after a navigation. */
  private watch(userId: string) {
    if (this.timers.has(userId)) return;
    const t = setInterval(() => {
      if (!this.session(userId)) return this.unwatch(userId);
      this.capture(userId).catch((e) => this.ctx.log.warn('[browser] logins capture failed', e?.message));
    }, CAPTURE_MS);
    t.unref?.();
    this.timers.set(userId, t);
  }

  private unwatch(userId: string) {
    const t = this.timers.get(userId);
    if (t) clearInterval(t);
    this.timers.delete(userId);
    const c = this.changeTimers.get(userId);
    if (c) clearTimeout(c);
    this.changeTimers.delete(userId);
  }

  private soon(userId: string) {
    if (this.changeTimers.has(userId)) return;
    const t = setTimeout(() => {
      this.changeTimers.delete(userId);
      this.capture(userId).catch(() => {});
    }, 2500);
    t.unref?.();
    this.changeTimers.set(userId, t);
  }

  /**
   * The login profile closed (the owner closed the window, or it was idle). Read it once more, invisibly (headless,
   * no window, no focus), so the last sign-in also reaches the bots; unless TeamBot closed it itself after a capture.
   */
  closed(s: BrowserSession) {
    const userId = s.opts.userId;
    this.unwatch(userId);
    this.emit(userId);
    if (this.quiet.delete(userId) || this.rereading.has(userId) || this.stopped) return;
    this.rereading.add(userId);
    (async () => {
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 800 * (i + 1)));
        try {
          await this.launch(userId, false);
          await this.capture(userId);
          this.quiet.add(userId);
          await this.svc.browsers.close(this.key(userId));
          return;
        } catch {
          /* the profile may still be locked by the closing browser: try again */
        }
      }
    })()
      .catch(() => {})
      .finally(() => this.rereading.delete(userId));
  }

  /** Read cookies and local storage of the running login profile; store + share when something changed. */
  async capture(userId: string): Promise<boolean> {
    const s = this.session(userId);
    if (!s) return false;
    const cookies = (await s.context.cookies()).map(cleanCookie).filter(Boolean) as LoginCookie[];
    const seen: LoginOrigin[] = [];
    for (const p of s.pages()) {
      let origin: string;
      try {
        const u = new URL(p.url());
        if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
        origin = u.origin;
      } catch {
        continue;
      }
      const items = await p
        .evaluate(
          ({ max, maxValue }) => {
            const out: { name: string; value: string }[] = [];
            for (let i = 0; i < localStorage.length && out.length < max; i++) {
              const name = localStorage.key(i);
              if (name === null) continue;
              const value = localStorage.getItem(name) ?? '';
              if (typeof value === 'string' && value.length <= maxValue) out.push({ name: String(name), value });
            }
            return out;
          },
          { max: MAX_ITEMS, maxValue: MAX_VALUE },
        )
        .catch(() => null);
      if (Array.isArray(items)) seen.push({ origin, localStorage: items.filter((x) => x && typeof x.name === 'string' && typeof x.value === 'string') });
    }
    const prev = this.state(userId);
    const next = mergeCaptured(prev, cookies, seen);
    if (digest(next) === digest(prev)) return false;
    // no audit row per capture: cookies change all the time while the owner browses (opened/logout/wipe are audited)
    this.save(userId, next);
    this.emit(userId);
    await this.push(userId);
    return true;
  }

  // ---------------- stored state (encrypted at rest) ----------------

  private row(userId: string) {
    return this.ctx.store.one<{ state_enc: string; updated_at: string }>('SELECT state_enc, updated_at FROM browser_login_state WHERE user_id = ?', userId) || null;
  }

  /** The stored login state (decrypted, in memory only). */
  state(userId: string): LoginState | null {
    const row = this.row(userId);
    const stamp = row?.updated_at || '';
    const c = this.cache.get(userId);
    if (c && c.stamp === stamp) return c.state;
    let state: LoginState | null = null;
    if (row) {
      try {
        const raw = JSON.parse(this.ctx.secrets.decrypt(row.state_enc));
        state = { cookies: (raw.cookies || []).map(cleanCookie).filter(Boolean), origins: Array.isArray(raw.origins) ? raw.origins : [] };
      } catch {
        state = null; // another master key: as if nothing was stored
      }
    }
    this.cache.set(userId, { stamp, state, digest: digest(state) });
    return state;
  }

  /** Store a state encrypted (or remove it: null). Its time stamp is the version the bots follow. */
  save(userId: string, state: LoginState | null) {
    this.ctx.store.tx(() => {
      this.ctx.store.exec('DELETE FROM browser_login_state WHERE user_id = ?', userId);
      if (state) {
        // a strictly newer stamp, also within the same millisecond
        const prev = this.cache.get(userId)?.stamp || '';
        let stamp = now();
        if (stamp <= prev) stamp = new Date(Date.parse(prev) + 1).toISOString();
        this.ctx.store.exec('INSERT INTO browser_login_state (user_id, state_enc, updated_at) VALUES (?, ?, ?)', userId, this.ctx.secrets.encrypt(JSON.stringify(state)), stamp);
      }
    });
    this.cache.delete(userId);
  }

  private stamp(userId: string) {
    return this.row(userId)?.updated_at || '-';
  }

  private applied(profileId: string): AppliedState {
    const row = this.ctx.store.one<{ applied_enc: string }>('SELECT applied_enc FROM browser_login_sync WHERE profile_id = ?', profileId);
    if (!row) return { cookies: {}, storage: {} };
    try {
      const a = JSON.parse(this.ctx.secrets.decrypt(row.applied_enc));
      return { cookies: a.cookies || {}, storage: a.storage || {} };
    } catch {
      return { cookies: {}, storage: {} };
    }
  }

  private saveApplied(profile: BrowserProfile, a: AppliedState) {
    this.ctx.store.tx(() => {
      this.ctx.store.exec('DELETE FROM browser_login_sync WHERE profile_id = ?', profile.id);
      if (Object.keys(a.cookies).length || Object.keys(a.storage).length)
        this.ctx.store.exec('INSERT INTO browser_login_sync (profile_id, user_id, applied_enc, updated_at) VALUES (?, ?, ?, ?)', profile.id, profile.user_id, this.ctx.secrets.encrypt(JSON.stringify(a)), now());
    });
  }

  forgetProfile(profileId: string) {
    this.ctx.store.exec('DELETE FROM browser_login_sync WHERE profile_id = ?', profileId);
  }

  // ---------------- into the bots ----------------

  /**
   * Bring one bot browser in line with the owner's logins (or take them out again when the bot may not have them).
   * Cheap when nothing changed. Never shows anything: only cookie calls, and at the start of a browser an invisible
   * extra tab (whose requests TeamBot answers itself) to put local storage in place.
   */
  async syncInto(agent: Agent, profile: BrowserProfile, s: SyncTarget): Promise<void> {
    if (s.closed) return;
    const on = this.enabledFor(agent, profile);
    const mark = on ? this.stamp(agent.user_id) : 'off';
    if (this.marks.get(s) === mark) return;
    const first = !this.marks.has(s);
    const prev = this.locks.get(profile.id) || Promise.resolve();
    const job = prev
      .catch(() => {})
      .then(async () => {
        if (this.marks.get(s) === mark || s.closed) return;
        const applied = this.applied(profile.id);
        const state = on ? this.state(agent.user_id) : null;
        if (!state && !Object.keys(applied.cookies).length && !Object.keys(applied.storage).length) {
          this.marks.set(s, mark);
          return;
        }
        const bot = ((await s.context.cookies()) as any[]).map(cleanCookie).filter(Boolean) as LoginCookie[];
        const plan = planCookieSync(state?.cookies || [], bot, applied.cookies);
        const gone = plan.remove.map((c) => ({ ...c, value: '', expires: 1 }));
        await addCookies(s.context, gone);
        await addCookies(s.context, plan.add);
        let storage = applied.storage;
        if (state) {
          const sp = planStorageSync(state.origins, applied.storage);
          // local storage only when a browser starts (an extra tab while the bot works would get in its way); what is
          // not done yet stays pending until the next start
          storage = first ? await this.putStorage(s, sp.pending, agent, sp.applied, applied.storage) : { ...applied.storage };
        } else storage = {};
        this.saveApplied(profile, { cookies: plan.applied, storage });
        this.marks.set(s, mark);
      });
    this.locks.set(profile.id, job);
    try {
      await job;
    } finally {
      if (this.locks.get(profile.id) === job) this.locks.delete(profile.id);
    }
  }

  /** Local storage per origin through one invisible tab whose requests TeamBot answers itself (nothing goes out). */
  private async putStorage(s: SyncTarget, pending: { origin: string; items: [string, string][] }[], agent: Agent, want: Record<string, string>, had: Record<string, string>) {
    const done: Record<string, string> = {};
    // keep what was applied before for origins that are still in the state
    for (const [k, h] of Object.entries(had)) if (want[k] === h) done[k] = h;
    if (!pending.length) return done;
    const policy = this.svc.policyOf(this.svc.config(agent));
    const before = s.active;
    let page: any = null;
    try {
      page = await s.context.newPage();
      await page.route('**/*', (r: any) => r.fulfill({ status: 200, contentType: 'text/html', body: '<html></html>' }).catch(() => {}));
      for (const o of pending.slice(0, 40)) {
        if (navigationViolation(o.origin, policy)) continue;
        try {
          await page.goto(o.origin, { timeout: 10_000 });
          await page.evaluate((items: [string, string][]) => {
            for (const [k, v] of items) localStorage.setItem(k, v);
          }, o.items);
          for (const [k, v] of o.items) done[storageKey(o.origin, k)] = valueHash(v);
        } catch {
          /* this origin next time */
        }
      }
    } catch {
      /* no extra tab possible (tab limit): next start */
    } finally {
      await page?.close().catch(() => {});
      if (before && !before.isClosed() && s.setActive) s.setActive(before);
    }
    return done;
  }

  /** Every running browser of this owner's bots follows the login profile now (each in its own profile, at once). */
  async push(userId: string) {
    const jobs: Promise<void>[] = [];
    for (const a of this.ctx.store.agents(userId)) {
      const p = this.svc.findProfile(a);
      if (!p || p.shared) continue;
      const s = this.svc.browsers.get('p:' + p.id);
      if (s) jobs.push(this.syncInto(a, p, s).catch((e) => this.ctx.log.warn('[browser] logins sync failed', e?.message)));
    }
    await Promise.all(jobs);
  }

  /** One bot: "Gebruik mijn logins" changed, follow it right away if its browser runs. */
  async refresh(agent: Agent) {
    const p = this.svc.findProfile(agent);
    if (!p || p.shared) return;
    const s = this.svc.browsers.get('p:' + p.id);
    if (s) await this.syncInto(agent, p, s).catch(() => {});
  }

  // ---------------- the owner's card ----------------

  async view(u: User) {
    const s = this.session(u.id);
    const caps = await this.svc.caps();
    const bots = this.ctx.store.agents(u.id).filter((a) => this.enabledFor(a)).length;
    return {
      allowed: this.allowed(u),
      running: !!s,
      visible: !!s?.headed,
      canWindow: caps.caps.visible.status === 'available',
      sites: this.allowed(u) ? sitesOf(this.state(u.id)) : [],
      updated_at: this.row(u.id)?.updated_at || null,
      bots,
    };
  }

  /** "Uitloggen" for one site in the login profile, and so in every bot that got it from there. */
  async logoutSite(u: User, site: string) {
    if (!this.allowed(u)) throw new HttpError(403, 'Alleen de eigenaar van deze computer heeft “Mijn logins”.');
    const clean = siteOf(site);
    if (!clean) throw new HttpError(400, 'Onbekende site');
    const re = new RegExp(`(^|\\.)${clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
    // the profile on disk has the cookies too: clear them there as well (started invisibly when it is not open)
    const running = !!this.session(u.id);
    const s = this.session(u.id) || (await this.launch(u.id, false));
    try {
      const domains = [...new Set((await s.context.cookies()).map((c) => c.domain.replace(/^\./, '')).filter((d) => re.test(d)))];
      await s.context.clearCookies({ domain: re });
      try {
        const cdp = await s.context.newCDPSession(s.active);
        for (const d of [...new Set([clean, ...domains])]) for (const scheme of ['https', 'http']) await cdp.send('Storage.clearDataForOrigin', { origin: `${scheme}://${d}`, storageTypes: 'all' }).catch(() => {});
        await cdp.detach().catch(() => {});
      } catch {
        /* cookies are gone; site storage is best effort */
      }
      const prev = this.state(u.id);
      if (prev) {
        const next: LoginState = {
          cookies: prev.cookies.filter((c) => siteOf(c.domain) !== clean),
          origins: prev.origins.filter((o) => siteOf(o.origin) !== clean),
        };
        this.save(u.id, next.cookies.length || next.origins.length ? next : null);
      }
      // the stored list is what the browser starts with: read the browser again so both agree
      await this.capture(u.id);
    } finally {
      if (!running) {
        this.quiet.add(u.id);
        await this.svc.browsers.close(s.key).catch(() => {});
      }
    }
    await this.push(u.id);
    this.ctx.audit(u.id, 'browser.logins_logout_site', { site: clean });
    this.emit(u.id);
    return { ok: true, site: clean };
  }

  /** "Alles wissen": the login profile is emptied and every bot loses what it got from it (its own logins stay). */
  async wipe(u: User) {
    if (!this.allowed(u)) throw new HttpError(403, 'Alleen de eigenaar van deze computer heeft “Mijn logins”.');
    if (this.session(u.id)) {
      this.quiet.add(u.id);
      await this.svc.browsers.close(this.key(u.id));
    }
    this.unwatch(u.id);
    await this.svc.browsers.removeProfile(this.dir(u.id));
    this.save(u.id, null);
    await this.push(u.id);
    this.ctx.audit(u.id, 'browser.logins_wiped', {});
    this.emit(u.id);
    return { ok: true };
  }

  /** Only counts and flags: never a site's cookie or value. */
  private emit(userId: string) {
    const s = this.session(userId);
    this.ctx.events.emit(userId, 'computer.logins', { running: !!s, visible: !!s?.headed, sites: sitesOf(this.state(userId)).length });
  }

  stop() {
    this.stopped = true;
    for (const id of [...this.timers.keys()]) this.unwatch(id);
  }
}
