import type { Settings } from "@teambot/contracts";
import type { Autostart, AutostartPlan } from "./autostart.ts";
import type { DesktopConfig } from "./config.ts";
import type { EngineClient } from "./engine/client.ts";
import { createEventStream as defaultEventStream, type EventStream, type EventStreamDeps } from "./engine/events.ts";
import type { EngineState, EngineSupervisor } from "./engine/supervisor.ts";
import { hotkeyProblemText, type HotkeyStatus, type StopHotkey } from "./hotkey/index.ts";
import type { DesktopLocale, Translate } from "./i18n.ts";
import { createKeepAwake, type PowerSaveBlockerLike } from "./keep-awake.ts";
import { errorText, type Log } from "./log.ts";
import { createNeedsYouNotifier, NOTIFICATION_EVENT_TYPES, type DesktopNotice } from "./notifications.ts";
import { createPcControlTracker, PC_CONTROL_EVENT_TYPES, type PcControlTracker } from "./pc-control.ts";
import { createPresenceReporter, type PresenceProbes } from "./presence.ts";
import type { DesktopPrefs } from "./prefs.ts";
import { createStatusModel, engineFailureText, STATUS_EVENT_TYPES, type StatusModel, type StatusView } from "./status.ts";
import { createHostStop, createResumeAll, createStopAll, type HostStopOutcome, type ResumeAllOutcome, type StopAllOutcome } from "./stop-all.ts";
import type { PcControlIndicator } from "./ui/indicator.ts";
import type { TrayActions, TrayController, TrayExtras } from "./ui/tray.ts";
import type { MainWindowController } from "./ui/window.ts";

/** A stop hotkey whose helper died is re-registered at most this often; otherwise the user is told. */
const HOTKEY_HEAL_INTERVAL_MS = 5 * 60_000;

/** Event types the shell subscribes to (sent as ?types=); token deltas (run.text, run.reasoning) are not among them. */
export const SHELL_EVENT_TYPES: ReadonlySet<string> = new Set([...STATUS_EVENT_TYPES, ...PC_CONTROL_EVENT_TYPES, ...NOTIFICATION_EVENT_TYPES]);

export interface DesktopAppDeps {
  config: DesktopConfig;
  t: Translate;
  log: Log;
  client: EngineClient;
  supervisor: EngineSupervisor;
  prefs: DesktopPrefs;
  autostart: Autostart;
  /** Native toast (Electron Notification); onClick opens the dashboard. */
  notify: (n: DesktopNotice, onClick?: () => void) => void;
  createTray: (actions: TrayActions, extras: () => TrayExtras) => TrayController;
  createWindow: (hooks: { onRetry: () => void; onHiddenToTray: () => void; onHide: () => void }) => MainWindowController;
  createIndicator: (hooks: { onStop: () => void; hotkeyLabel: () => string | undefined; agentName: (id: string | undefined) => string }) => PcControlIndicator;
  /** onChange: the hotkey stopped working on its own (Win32 helper gone). */
  createHotkey: (onPress: () => void, onChange: (s: HotkeyStatus) => void) => StopHotkey;
  openLogs: () => void;
  /** Called after cleanup to end the process (app.exit / app.quit). */
  exit: () => void;
  /** Switches the translator `t` reads from; true when the language really changed. */
  setLocale?: (locale: DesktopLocale) => boolean;
  /** powerMonitor idle time and lock state for POST /presence (host input tools refuse without it). */
  presence: PresenceProbes;
  /** powerSaveBlocker: the PC stays awake while agents work (tray option, on by default). */
  powerSave: PowerSaveBlockerLike;
  createEventStream?: (deps: EventStreamDeps) => EventStream;
  pcTracker?: PcControlTracker;
  statusModel?: StatusModel;
  /** Wait for a Scheduled-Task engine before forking one. Default 60 s. */
  serviceWaitMs?: number;
  presenceIntervalMs?: number;
  keepAwakeGraceMs?: number;
}

export interface DesktopApp {
  start(): Promise<void>;
  /** Kill switch (tray). */
  stopAll(): Promise<StopAllOutcome>;
  /** Emergency stop of PC control (stop hotkey, indicator, tray). */
  stopPc(): Promise<HostStopOutcome>;
  resumeAll(): Promise<ResumeAllOutcome>;
  showWindow(): void;
  quit(): Promise<void>;
  isQuitting(): boolean;
  /** powerMonitor lock-screen / unlock-screen. */
  setScreenLocked(locked: boolean): void;
  /** powerMonitor resume: report presence now instead of at the next tick. */
  systemResumed(): void;
  /** nativeTheme "updated": the OS switched between light and dark. */
  systemThemeChanged(): void;
  /** Plan applied at start (engine "own" or "service"); undefined before start(). */
  plan(): AutostartPlan | undefined;
  /** Delay before a Scheduled-Task engine is given up on (supervisor.externalWaitMs). */
  externalWaitMs(): number;
  status: StatusModel;
  pc: PcControlTracker;
}

/** An agent works or holds the PC: the PC must not fall asleep under it. */
const busy = (v: StatusView) => v.engine.kind === "running" && v.connected && (v.working > 0 || v.pc.active);

/** Composition of the shell: engine lifecycle, live events, tray, window, indicator, hotkey, presence and toasts. */
export function createDesktopApp(deps: DesktopAppDeps): DesktopApp {
  const { t, log, client, supervisor } = deps;
  const status = deps.statusModel ?? createStatusModel({ t });
  const pc = deps.pcTracker ?? createPcControlTracker();
  let quitting = false;
  let plan: AutostartPlan | undefined;
  let stream: EventStream | undefined;
  let lastFailure = "";
  let hotkeyText = deps.config.defaultHotkey;
  let halted = false;
  let engineRunning = false;
  let snapshotError: string | undefined;

  const notifier = createNeedsYouNotifier({
    t,
    show: (n) => deps.notify(n, () => mainWindow.open(n.link)),
    isDashboardFocused: () => mainWindow.isFocused(),
  });

  const presence = createPresenceReporter({
    idleSeconds: () => deps.presence.idleSeconds(),
    isLocked: () => deps.presence.isLocked(),
    report: (p) => client.presence(p),
    log,
    ...(deps.presenceIntervalMs !== undefined ? { intervalMs: deps.presenceIntervalMs } : {}),
  });

  const keepAwake = createKeepAwake({
    blocker: deps.powerSave,
    enabled: () => deps.prefs.get().keepAwake !== false,
    ...(deps.keepAwakeGraceMs !== undefined ? { graceMs: deps.keepAwakeGraceMs } : {}),
  });

  const setHalted = (v: boolean) => {
    if (halted === v) return;
    halted = v;
    tray.refresh();
  };

  const stopAll = createStopAll({
    client,
    supervisor,
    t,
    log,
    notify: (n) => deps.notify(n),
    onStopped: (o) => {
      pc.clear();
      if (o.kind === "stopped") setHalted(true);
    },
  });

  const resumeAll = createResumeAll({ client, t, log, notify: (n) => deps.notify(n), onResumed: () => setHalted(false) });

  const stopPc = createHostStop({ client, escalate: stopAll, t, log, notify: (n) => deps.notify(n), onStopped: (h) => pc.set(h) });

  let lastHeal = -Infinity;
  const hotkey = deps.createHotkey(() => void stopPc(), (st) => {
    if (quitting || st.active) return;
    log.warn(`stop hotkey ${st.hotkey} stopped working: ${st.reason ?? "unknown"}`);
    if (Date.now() - lastHeal > HOTKEY_HEAL_INTERVAL_MS) {
      lastHeal = Date.now();
      void applyHotkey(hotkeyText);
      return;
    }
    deps.notify({ title: t("notify.hotkeyFailed.title"), body: t("notify.hotkeyFailed.body", { hotkey: st.hotkey, reason: hotkeyProblemText(t, st) }), urgent: false });
    refreshTray();
  });

  const actions: TrayActions = {
    open: () => mainWindow.show(),
    stopAll: () => void stopAll(),
    resumeAll: () => void resumeAll(),
    stopPc: () => void stopPc(),
    restartEngine: () => void supervisor.restart(),
    openLogs: () => deps.openLogs(),
    quit: () => void app.quit(),
    setOpenAtLogin: (on) => {
      deps.autostart.set(on);
      tray.refresh();
    },
    setKeepAwake: (on) => {
      deps.prefs.update({ keepAwake: on });
      keepAwake.update(busy(status.view()));
      tray.refresh();
    },
  };
  const extras = (): TrayExtras => ({ halted, openAtLogin: deps.autostart.enabled(), keepAwake: deps.prefs.get().keepAwake !== false });
  const tray = deps.createTray(actions, extras);
  const refreshTray = () => tray.update(status.view(), hotkey.status());

  const mainWindow = deps.createWindow({
    onRetry: () => void supervisor.restart(),
    onHiddenToTray: () => {
      if (deps.prefs.get().trayHintShown) return;
      deps.prefs.update({ trayHintShown: true });
      deps.notify({ title: t("notify.keepsRunning.title"), body: t("notify.keepsRunning.body"), urgent: false });
    },
    onHide: () => void refreshSettings(),
  });

  const indicator = deps.createIndicator({
    onStop: () => void stopPc(),
    hotkeyLabel: () => (hotkey.status().active ? hotkey.status().hotkey : undefined),
    agentName: (id) => status.agentName(id),
  });

  const applyHotkey = async (text: string) => {
    hotkeyText = text;
    const before = hotkey.status();
    const st: HotkeyStatus = await hotkey.set(text);
    if (!st.active && (before.active || before.hotkey !== st.hotkey || before.reason !== st.reason)) {
      log.warn(`stop hotkey ${st.hotkey || text} not active: ${st.reason ?? "unknown"}`);
      deps.notify({ title: t("notify.hotkeyFailed.title"), body: t("notify.hotkeyFailed.body", { hotkey: st.hotkey || text, reason: hotkeyProblemText(t, st) }), urgent: false });
    } else if (st.active && !before.active) log.info(`stop hotkey ${st.hotkey} active (${st.backend})`);
    refreshTray();
    indicator.update(pc.state());
  };

  const relocalize = (lang: DesktopLocale) => {
    status.refresh();
    tray.refresh();
    indicator.setLang(lang);
    mainWindow.setLang(lang);
  };

  const applySettings = async (s: Settings) => {
    if (deps.setLocale?.(s.locale)) relocalize(s.locale);
    if (s.theme !== deps.prefs.get().theme) {
      deps.prefs.update({ theme: s.theme });
      mainWindow.refreshTheme();
    }
    if (s.pcAccessHotkey && s.pcAccessHotkey !== hotkeyText) await applyHotkey(s.pcAccessHotkey);
  };

  async function refreshSettings() {
    if (supervisor.state().kind !== "running") return;
    const s = await client.settings();
    if (s) await applySettings(s);
  }

  /** Agents, approvals and host control as of now; events newer than the request keep their state (see seed). */
  const refreshSnapshot = async () => {
    const asOf = stream?.lastSeq() ?? -1;
    const [agents, approvals, host] = await Promise.allSettled([client.agents(), client.approvals(), client.host()]);
    status.seed({
      ...(agents.status === "fulfilled" ? { agents: agents.value } : {}),
      ...(approvals.status === "fulfilled" ? { approvals: approvals.value } : {}),
    }, asOf);
    if (host.status === "fulfilled") pc.seed(host.value, asOf);
    const failed = [agents, approvals, host].flatMap((r) => (r.status === "rejected" ? [errorText(r.reason)] : []));
    const text = failed.join("; ") || undefined;
    if (text && text !== snapshotError) log.warn(`snapshot incomplete: ${text}`);
    snapshotError = text;
    await refreshSettings();
  };

  const openStream = () => {
    if (stream) return;
    const make = deps.createEventStream ?? defaultEventStream;
    stream = make({
      baseUrl: deps.config.baseUrl,
      token: () => client.token(),
      invalidateToken: () => client.invalidateToken(),
      types: SHELL_EVENT_TYPES,
      log,
      onEvent: (e) => {
        status.apply(e);
        pc.apply(e);
        notifier.handle(e);
      },
      onConnected: () => {
        status.setConnected(true);
        presence.nudge();
        void refreshSnapshot();
      },
      onDisconnected: (reason) => {
        status.setConnected(false);
        log.warn(`event stream disconnected: ${reason}`);
        if (!quitting && supervisor.state().kind === "running") void supervisor.recheck();
      },
    });
    stream.start();
  };

  const onEngine = (s: EngineState) => {
    const wasRunning = engineRunning;
    engineRunning = s.kind === "running";
    if (s.kind === "running") {
      // Every engine start makes a new session token; the window's cookie must not get the previous one.
      client.invalidateToken();
      // A fresh engine process starts with an open gate: nothing of an earlier stop-all is left to resume.
      if (!wasRunning && s.mode === "own") halted = false;
    }
    status.setEngine(s);
    mainWindow.setEngine(s);
    if (s.kind === "running") {
      lastFailure = "";
      openStream();
      presence.start();
    } else {
      presence.stop();
      pc.clear();
    }
    if (s.kind === "failed" && s.detail !== lastFailure && !quitting) {
      lastFailure = s.detail;
      deps.notify({ title: t("notify.engineFailed.title"), body: t("notify.engineFailed.body", { detail: engineFailureText(t, s, { sentence: true }) }), urgent: false }, () => mainWindow.show());
    }
  };

  status.onChange((v) => {
    tray.update(v, hotkey.status());
    keepAwake.update(busy(v));
  });
  pc.onChange((s) => {
    status.setPc(s);
    indicator.update(s);
  });
  supervisor.onState(onEngine);

  const app: DesktopApp = {
    status,
    pc,
    plan: () => plan,
    externalWaitMs: () => (plan?.engine === "service" ? (deps.serviceWaitMs ?? 60_000) : 0),
    isQuitting: () => quitting,
    showWindow: () => mainWindow.show(),
    stopAll,
    stopPc,
    resumeAll,
    setScreenLocked: (locked) => presence.setLocked(locked),
    systemResumed: () => presence.nudge(),
    systemThemeChanged: () => mainWindow.refreshTheme(),
    async start() {
      log.info(`TeamBot desktop starting (engine ${deps.config.baseUrl}, home ${deps.config.home})`);
      refreshTray();
      if (!deps.config.startHidden) mainWindow.show();
      plan = await deps.autostart.apply();
      log.info(`autostart: login item ${plan.loginItem ? "on" : "off"}, engine ${plan.engine}`);
      void applyHotkey(deps.config.defaultHotkey);
      await supervisor.start();
    },
    async quit() {
      if (quitting) return;
      quitting = true;
      log.info("TeamBot desktop quitting");
      hotkey.dispose();
      stream?.close();
      presence.stop();
      keepAwake.dispose();
      indicator.destroy();
      pc.dispose();
      // The window goes before the engine stops: its event streams would reconnect and fail while the engine closes.
      mainWindow.destroy();
      try {
        await supervisor.stop();
      } catch (err) {
        log.error("engine stop failed", err);
      }
      tray.destroy();
      deps.exit();
    },
  };
  return app;
}
