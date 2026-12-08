import type { Settings } from "@teambot/contracts";
import type { Autostart, AutostartPlan } from "./autostart.ts";
import type { DesktopConfig } from "./config.ts";
import type { EngineClient } from "./engine/client.ts";
import { createEventStream as defaultEventStream, type EventStream, type EventStreamDeps } from "./engine/events.ts";
import type { EngineState, EngineSupervisor } from "./engine/supervisor.ts";
import { hotkeyProblemText, type HotkeyStatus, type StopHotkey } from "./hotkey/index.ts";
import type { DesktopLocale, Translate } from "./i18n.ts";
import { errorText, type Log } from "./log.ts";
import { createNeedsYouNotifier, NOTIFICATION_EVENT_TYPES, type DesktopNotice } from "./notifications.ts";
import { createPcControlTracker, PC_CONTROL_EVENT_TYPES, type PcControlTracker } from "./pc-control.ts";
import type { DesktopPrefs } from "./prefs.ts";
import { createStatusModel, STATUS_EVENT_TYPES, type StatusModel } from "./status.ts";
import { createStopAll, type StopAllOutcome } from "./stop-all.ts";
import type { PcControlIndicator } from "./ui/indicator.ts";
import type { TrayActions, TrayController } from "./ui/tray.ts";
import type { MainWindowController } from "./ui/window.ts";

/** Event types the shell subscribes to; streaming deltas (run.text, run.reasoning) are not among them. */
/** A stop hotkey whose helper died is re-registered at most this often; otherwise the user is told. */
const HOTKEY_HEAL_INTERVAL_MS = 5 * 60_000;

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
  createTray: (actions: TrayActions) => TrayController;
  createWindow: (hooks: { onRetry: () => void; onHiddenToTray: () => void; onHide: () => void }) => MainWindowController;
  createIndicator: (hooks: { onStop: () => void; hotkeyLabel: () => string | undefined; agentName: (id: string | undefined) => string }) => PcControlIndicator;
  /** onChange: the hotkey stopped working on its own (Win32 helper gone). */
  createHotkey: (onPress: () => void, onChange: (s: HotkeyStatus) => void) => StopHotkey;
  openLogs: () => void;
  /** Called after cleanup to end the process (app.exit / app.quit). */
  exit: () => void;
  setLocale?: (locale: DesktopLocale) => void;
  createEventStream?: (deps: EventStreamDeps) => EventStream;
  pcTracker?: PcControlTracker;
  statusModel?: StatusModel;
  /** Wait for a Scheduled-Task engine before forking one. Default 60 s. */
  serviceWaitMs?: number;
}

export interface DesktopApp {
  start(): Promise<void>;
  stopAll(): Promise<StopAllOutcome>;
  showWindow(): void;
  quit(): Promise<void>;
  isQuitting(): boolean;
  /** Plan applied at start (engine "own" or "service"); undefined before start(). */
  plan(): AutostartPlan | undefined;
  /** Delay before a Scheduled-Task engine is given up on (supervisor.externalWaitMs). */
  externalWaitMs(): number;
  status: StatusModel;
  pc: PcControlTracker;
}

/** Composition of the shell: engine lifecycle, live events, tray, window, indicator, hotkey and toasts. */
export function createDesktopApp(deps: DesktopAppDeps): DesktopApp {
  const { t, log, client, supervisor } = deps;
  const status = deps.statusModel ?? createStatusModel({ t });
  const pc = deps.pcTracker ?? createPcControlTracker();
  let quitting = false;
  let plan: AutostartPlan | undefined;
  let stream: EventStream | undefined;
  let lastFailure = "";
  let hotkeyText = deps.config.defaultHotkey;

  const notifier = createNeedsYouNotifier({
    t,
    show: (n) => deps.notify(n, () => mainWindow.open(n.link)),
    isDashboardFocused: () => mainWindow.isFocused(),
  });

  const stopAll = createStopAll({
    client,
    supervisor,
    t,
    log,
    notify: (n) => deps.notify(n),
    onStopped: () => pc.clear(),
  });

  let lastHeal = -Infinity;
  const hotkey = deps.createHotkey(() => void stopAll(), (st) => {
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
    restartEngine: () => void supervisor.restart(),
    openLogs: () => deps.openLogs(),
    quit: () => void app.quit(),
    setOpenAtLogin: (on) => {
      deps.autostart.set(on);
      refreshTray();
    },
  };
  const tray = deps.createTray(actions);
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
    onStop: () => void stopAll(),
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
  };

  const applySettings = async (s: Settings) => {
    if (deps.setLocale) {
      deps.setLocale(s.locale);
      refreshTray();
    }
    if (s.pcAccessHotkey && s.pcAccessHotkey !== hotkeyText) await applyHotkey(s.pcAccessHotkey);
  };

  async function refreshSettings() {
    if (supervisor.state().kind !== "running") return;
    const s = await client.settings();
    if (s) await applySettings(s);
  }

  const refreshSnapshot = async () => {
    try {
      const [agents, approvals] = await Promise.all([client.agents(), client.approvals()]);
      status.seed({ agents, approvals });
    } catch (err) {
      log.warn(`snapshot failed: ${errorText(err)}`);
    }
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
        void refreshSnapshot();
      },
      onDisconnected: (reason) => {
        status.setConnected(false);
        log.warn(`event stream disconnected: ${reason}`);
        const s = supervisor.state();
        if (!quitting && s.kind === "running" && s.mode === "external") void supervisor.recheck();
      },
    });
    stream.start();
  };

  const onEngine = (s: EngineState) => {
    // Every engine start makes a new session token; the window's cookie must not get the previous one.
    if (s.kind === "running") client.invalidateToken();
    status.setEngine(s);
    mainWindow.setEngine(s);
    if (s.kind === "running") {
      lastFailure = "";
      openStream();
    }
    if (s.kind === "failed" && s.detail !== lastFailure && !quitting) {
      lastFailure = s.detail;
      deps.notify({ title: t("notify.engineFailed.title"), body: t("notify.engineFailed.body", { detail: s.detail }), urgent: false }, () => mainWindow.show());
    }
    if (s.kind !== "running") pc.clear();
  };

  status.onChange((v) => tray.update(v, hotkey.status()));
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
      indicator.destroy();
      pc.dispose();
      try {
        await supervisor.stop();
      } catch (err) {
        log.error("engine stop failed", err);
      }
      tray.destroy();
      mainWindow.destroy();
      deps.exit();
    },
  };
  return app;
}
