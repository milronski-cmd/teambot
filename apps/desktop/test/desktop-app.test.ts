import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createDesktopApp, createEventStream, type EventStream, createDesktopPrefs, createEngineClient, createEngineSupervisor, createStopHotkey, resolveDesktopConfig, silentLog,
  SHELL_EVENT_TYPES, type DesktopAppDeps, type DesktopLocale, type DesktopNotice, type EngineClient, type EngineState, type EngineSupervisor, type EventStreamDeps,
  type HotkeyStatus, type PcControlState, type TrayActions, type TrayExtras, type WireEvent,
} from "../src/index.ts";
import { startEngine, type FakeEngine } from "./fixtures/fake-engine.ts";
import { ev, nl } from "./helpers.ts";
import { tempDirs } from "./temp-dirs.ts";

const appHome = tempDirs("tb-desktop-app-");
const fakeHome = tempDirs("tb-desktop-fake-");

const windowFake = () => ({ show: vi.fn(), open: vi.fn(), hide: vi.fn(), isFocused: () => false, setEngine: vi.fn(), setLang: vi.fn(), refreshTheme: vi.fn(), destroy: vi.fn() });
const trayFake = () => ({ update: vi.fn(), refresh: vi.fn(), destroy: vi.fn() });
const presenceFake = () => ({ idleSeconds: () => 3, isLocked: () => false });
const powerSaveFake = () => {
  let next = 1;
  const active = new Set<number>();
  return { active, start: vi.fn(() => (active.add(next), next++)), stop: vi.fn((id: number) => void active.delete(id)) };
};

/** The whole shell minus Electron: real client, supervisor, stream and models against the fake engine. */
async function setup() {
  const engine: FakeEngine = await startEngine();
  const home = appHome();
  const config = resolveDesktopConfig({ env: { TEAMBOT_HOME: home, TEAMBOT_PORT: String(engine.port) }, argv: ["x", "--hidden"] });
  const client = createEngineClient({ baseUrl: config.baseUrl, home });
  const exitSpy = vi.fn();
  const supervisor = createEngineSupervisor({ client, requestShutdown: () => client.shutdown(), fork: () => { throw new Error("must attach, not fork"); }, healthPollMs: 5 });
  const notices: DesktopNotice[] = [];
  const indicatorStates: PcControlState[] = [];
  const indicatorLang: string[] = [];
  const hotkeyCallbacks = new Map<string, () => void>();
  const locales: DesktopLocale[] = [];
  let trayActions: TrayActions | undefined;
  let trayExtras: (() => TrayExtras) | undefined;
  let streamDeps: EventStreamDeps | undefined;
  let stream: EventStream | undefined;
  const win = windowFake();
  const prefs = createDesktopPrefs({ file: join(home, "desktop.json") });
  const app = createDesktopApp({
    config,
    t: nl,
    log: silentLog,
    client,
    supervisor,
    prefs,
    autostart: { apply: async () => ({ loginItem: false, engine: "own" }), enabled: () => undefined, set: () => {} },
    notify: (n) => notices.push(n),
    openLogs: () => {},
    exit: exitSpy,
    presence: presenceFake(),
    powerSave: powerSaveFake(),
    setLocale: (l) => (locales.push(l), l !== "nl"),
    createTray: (a, x) => {
      trayActions = a;
      trayExtras = x;
      return trayFake();
    },
    createWindow: () => win,
    createIndicator: () => ({ update: (s) => void indicatorStates.push(s), setLang: (l) => void indicatorLang.push(l), destroy: vi.fn() }),
    createHotkey: (onPress) =>
      createStopHotkey({
        onPress,
        globalShortcut: { register: (a, cb) => (hotkeyCallbacks.set(a, cb), true), unregister: (a) => void hotkeyCallbacks.delete(a) },
        win32: (_b, onHotkey) => ({ start: async () => (hotkeyCallbacks.set("win32", onHotkey), { ok: true, registered: 2 }), stop: () => {} }),
      }),
    createEventStream: (d) => {
      streamDeps = d;
      stream = createEventStream({ ...d, backoffMs: [10] });
      return stream;
    },
  });
  return {
    engine, app, notices, indicatorStates, indicatorLang, hotkeyCallbacks, exitSpy, locales, win, prefs, home,
    tray: () => trayActions!, extras: () => trayExtras!(), streamDeps: () => streamDeps, stream: () => stream,
  };
}

describe("createDesktopApp", () => {
  it("subscribes only to the event types the shell needs (no token deltas, no tool-call guessing)", () => {
    expect(SHELL_EVENT_TYPES.has("run.text")).toBe(false);
    expect(SHELL_EVENT_TYPES.has("run.reasoning")).toBe(false);
    expect(SHELL_EVENT_TYPES.has("run.tool.call")).toBe(false);
    for (const t of ["notification", "approval.requested", "agent.status", "host.control"]) expect(SHELL_EVENT_TYPES.has(t)).toBe(true);
  });
});

/** createDesktopApp with plain fakes (no engine, no Electron). */
function fakeShell(over: Partial<DesktopAppDeps> = {}) {
  let onState: ((s: EngineState) => void) | undefined;
  let state: EngineState = { kind: "idle" };
  const supervisor = {
    start: async () => state, restart: vi.fn(), stop: vi.fn(async () => {}), kill: () => false, recheck: vi.fn(),
    state: () => state, owns: () => true,
    onState: (l: (s: EngineState) => void) => ((onState = l), () => {}),
  } as unknown as EngineSupervisor;
  const client = {
    baseUrl: "http://127.0.0.1:1", health: async () => undefined, token: async () => undefined, invalidateToken: () => {},
    stopAll: vi.fn(), resumeAll: vi.fn(), hostStop: vi.fn(), host: vi.fn(async () => ({ state: "free", queue: [] })), presence: vi.fn(async () => "pc"),
    settings: async () => undefined, agents: vi.fn(async () => []), approvals: async () => [], shutdown: async () => false,
  } as unknown as EngineClient & { agents: ReturnType<typeof vi.fn>; presence: ReturnType<typeof vi.fn> };
  const home = fakeHome();
  const notices: DesktopNotice[] = [];
  const powerSave = powerSaveFake();
  let streamDeps: EventStreamDeps | undefined;
  let lastSeq: number | undefined;
  const app = createDesktopApp({
    config: resolveDesktopConfig({ env: { TEAMBOT_HOME: home, TEAMBOT_PORT: "1" }, argv: ["x", "--hidden"] }),
    t: nl, log: silentLog, client, supervisor,
    prefs: createDesktopPrefs({ file: join(home, "desktop.json") }),
    autostart: { apply: async () => ({ loginItem: false, engine: "own" }), enabled: () => undefined, set: () => {} },
    notify: (n) => notices.push(n), openLogs: () => {}, exit: () => {},
    presence: presenceFake(),
    powerSave,
    createTray: () => trayFake(),
    createWindow: () => windowFake(),
    createIndicator: () => ({ update: vi.fn(), setLang: vi.fn(), destroy: vi.fn() }),
    createHotkey: () => ({ set: async (h: string) => ({ hotkey: h, active: true, backend: "electron" as const }), status: () => ({ hotkey: "", active: false, backend: "none" as const }), dispose: () => {} }),
    createEventStream: (d) => ((streamDeps = d), { start: () => {}, close: () => {}, lastSeq: () => lastSeq, connected: () => true }),
    ...over,
  });
  const emit = (s: EngineState) => {
    state = s;
    onState!(s);
  };
  const event = (e: WireEvent) => {
    lastSeq = Math.max(lastSeq ?? -1, e.seq);
    streamDeps!.onEvent(e);
  };
  return { app, client, supervisor, notices, powerSave, emit, event, stream: () => streamDeps!, setLastSeq: (n: number) => (lastSeq = n) };
}

describe("createDesktopApp with fakes", () => {
  it("drops the cached session token before the window loads a (re)started engine", () => {
    const order: string[] = [];
    const shell = fakeShell({
      createWindow: () => ({ ...windowFake(), setEngine: (s: EngineState) => void order.push(`window:${s.kind}`) }),
    });
    shell.client.invalidateToken = () => void order.push("invalidate");
    shell.emit({ kind: "running", mode: "own" });
    shell.emit({ kind: "restarting", attempt: 1, delayMs: 1, detail: "crash" });
    shell.emit({ kind: "running", mode: "own" });
    expect(order).toEqual(["invalidate", "window:running", "window:restarting", "invalidate", "window:running"]);
  });

  it("quit closes the dashboard window before the engine stops, and the tray last", async () => {
    const order: string[] = [];
    const shell = fakeShell({
      createWindow: () => ({ ...windowFake(), destroy: () => void order.push("window") }),
      createTray: () => ({ ...trayFake(), destroy: () => void order.push("tray") }),
      exit: () => void order.push("exit"),
    });
    (shell.supervisor.stop as ReturnType<typeof vi.fn>).mockImplementation(async () => void order.push("engine"));
    await shell.app.quit();
    expect(order).toEqual(["window", "engine", "tray", "exit"]);
  });

  it("re-registers a stop hotkey whose helper died, quietly; a second loss soon after is told to the user", async () => {
    let onChange: ((s: HotkeyStatus) => void) | undefined;
    const set = vi.fn(async (h: string): Promise<HotkeyStatus> => ({ hotkey: h, active: true, backend: "win32" }));
    const lost: HotkeyStatus = { hotkey: "Ctrl+Alt+Pause", active: false, backend: "win32", problem: "lost", reason: "helper exited (1)" };
    const shell = fakeShell({ createHotkey: (_p, c) => ((onChange = c), { set, status: () => lost, dispose: () => {} }) });
    onChange!(lost);
    await vi.waitFor(() => expect(set).toHaveBeenCalledWith("Ctrl+Alt+Pause"));
    expect(shell.notices).toHaveLength(0);
    onChange!(lost);
    expect(set).toHaveBeenCalledOnce();
    expect(shell.notices.at(-1)?.body).toContain("het hulpje voor de sneltoets is gestopt");
  });

  it("reports presence while the engine runs, at once on lock and unlock, and stops when the engine is gone", async () => {
    let locked = false;
    const shell = fakeShell({ presence: { idleSeconds: () => 42.7, isLocked: () => locked }, presenceIntervalMs: 60_000 });
    expect(shell.client.presence).not.toHaveBeenCalled();
    shell.emit({ kind: "running", mode: "external" });
    await vi.waitFor(() => expect(shell.client.presence).toHaveBeenCalledWith({ idleSeconds: 42, locked: false, shell: "desktop" }));
    locked = true;
    shell.app.setScreenLocked(true);
    await vi.waitFor(() => expect(shell.client.presence).toHaveBeenLastCalledWith({ idleSeconds: 42, locked: true, shell: "desktop" }));
    shell.emit({ kind: "stopped" });
    const calls = shell.client.presence.mock.calls.length;
    shell.app.systemResumed();
    await new Promise((r) => setTimeout(r, 10));
    expect(shell.client.presence.mock.calls.length).toBe(calls);
  });

  it("keeps the PC awake only while agents work (and not when the user turned it off)", async () => {
    const shell = fakeShell({ keepAwakeGraceMs: 5 });
    shell.emit({ kind: "running", mode: "own" });
    shell.stream().onConnected?.({ resumed: false });
    expect(shell.powerSave.start).not.toHaveBeenCalled();
    shell.event(ev("agent.status", { agentId: "agt_a", state: "working", spentTodayUsd: 0 }, { seq: 5 }));
    shell.app.status.flush();
    expect(shell.powerSave.active.size).toBe(1);
    shell.event(ev("agent.status", { agentId: "agt_a", state: "idle", spentTodayUsd: 0 }, { seq: 6 }));
    shell.app.status.flush();
    await vi.waitFor(() => expect(shell.powerSave.active.size).toBe(0));
  });

  it("a reconnect snapshot does not overwrite newer event state", async () => {
    const shell = fakeShell();
    shell.emit({ kind: "running", mode: "external" });
    shell.event(ev("agent.status", { agentId: "agt_a", state: "working", spentTodayUsd: 0 }, { seq: 30 }));
    let release: (v: unknown) => void = () => {};
    shell.client.agents.mockImplementationOnce(() => new Promise((r) => (release = r)));
    shell.setLastSeq(30);
    shell.stream().onConnected?.({ resumed: true });
    shell.event(ev("agent.status", { agentId: "agt_a", state: "waiting-user", spentTodayUsd: 0 }, { seq: 31 }));
    release([{ agent: { id: "agt_a", name: "Sanne" }, status: { agentId: "agt_a", state: "working", spentTodayUsd: 0 } }]);
    await vi.waitFor(() => expect(shell.app.status.agentName("agt_a")).toBe("Sanne"));
    expect(shell.app.status.view()).toMatchObject({ working: 0, waiting: 1 });
  });
});

describe("createDesktopApp against the fake engine", () => {
  it("attaches, follows host.control, stops PC control from the hotkey, kill switch + resume, toasts, language, quits", async () => {
    const env = await setup();
    try {
      await env.app.start();
      expect(env.app.status.view().engine).toMatchObject({ kind: "running", mode: "external" });
      await vi.waitFor(() => expect(env.stream()?.connected()).toBe(true));
      expect(env.engine.eventTypes?.split(",")).toEqual(expect.arrayContaining(["host.control", "notification", "agent.status"]));
      expect(env.engine.eventTypes).not.toContain("run.text");
      await vi.waitFor(() => expect(env.engine.presence.length).toBeGreaterThan(0));
      expect(env.engine.presence[0]).toEqual({ idleSeconds: 3, locked: false, shell: "desktop" });

      await vi.waitFor(() => expect(env.hotkeyCallbacks.has("win32")).toBe(true));

      env.engine.publish("host.control", { agentId: "agt_fake1", state: "waiting-for-idle", queue: [] });
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: true, state: "waiting-for-idle", agentId: "agt_fake1" }));
      env.engine.publish("host.control", { agentId: "agt_fake1", state: "in-use", since: new Date().toISOString(), queue: [] });
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: true, state: "in-use" }));
      await vi.waitFor(() => expect(env.app.status.agentName("agt_fake1")).toBe("Pc-hulp"));

      env.engine.publish("notification", { title: "Goedkeuring nodig", body: "Installeren?", priority: "high", reason: "needs-you", link: "/approvals" });
      env.engine.publish("notification", { title: "Samenvatting", body: "niets te doen", priority: "low", reason: "summary" });
      await vi.waitFor(() => expect(env.notices.some((n) => n.title === "Goedkeuring nodig")).toBe(true));
      expect(env.notices.some((n) => n.title === "Samenvatting")).toBe(false);

      env.hotkeyCallbacks.get("win32")!();
      await vi.waitFor(() => expect(env.engine.hostStopCalls).toBe(1));
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: false, state: "free" }));
      expect(env.engine.stopAllCalls).toBe(0);
      expect(env.notices.some((n) => n.title === "Pc-bediening gestopt")).toBe(true);

      env.tray().stopAll();
      await vi.waitFor(() => expect(env.extras().halted).toBe(true));
      expect(env.engine.stopAllCalls).toBe(1);
      env.tray().resumeAll();
      await vi.waitFor(() => expect(env.extras().halted).toBe(false));
      expect(env.engine.resumeAllCalls).toBe(1);

      env.engine.failHostStop = true;
      env.engine.publish("host.control", { agentId: "agt_fake1", state: "in-use", queue: [] });
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: true }));
      await env.app.stopPc();
      expect(env.engine.stopAllCalls).toBe(2);
      await vi.waitFor(() => expect(env.indicatorStates.at(-1)).toMatchObject({ active: false }));

      const themeRefreshes = env.win.refreshTheme.mock.calls.length;
      env.engine.settings = { ...env.engine.settings, locale: "en", theme: "dark", pcAccessHotkey: "Ctrl+Alt+F11" };
      env.streamDeps()!.onConnected?.({ resumed: true });
      await vi.waitFor(() => expect(env.hotkeyCallbacks.has("Control+Alt+F11")).toBe(true));
      expect(env.locales.at(-1)).toBe("en");
      expect(env.indicatorLang).toEqual(["en"]);
      expect(env.prefs.get().theme).toBe("dark");
      expect(createDesktopPrefs({ file: join(env.home, "desktop.json") }).get().theme).toBe("dark");
      expect(env.win.refreshTheme).toHaveBeenCalledTimes(themeRefreshes + 1);
      env.app.systemThemeChanged();
      expect(env.win.refreshTheme).toHaveBeenCalledTimes(themeRefreshes + 2);

      await env.app.quit();
      await vi.waitFor(() => expect(env.stream()!.connected()).toBe(false));
      expect(env.exitSpy).toHaveBeenCalledOnce();
      expect(env.app.isQuitting()).toBe(true);
      expect(env.engine.shutdownCalls).toBe(0);
    } finally {
      await env.engine.close();
    }
  });
});
