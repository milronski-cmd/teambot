/**
 * @teambot/desktop: the Electron shell. src/main.ts is the Electron entry; these factories are what it wires
 * together, exported for tests and for integration (each takes one deps object).
 */
export { createDesktopApp, SHELL_EVENT_TYPES, type DesktopApp, type DesktopAppDeps } from "./desktop-app.ts";
export { createEngineSupervisor, type EngineSupervisor, type EngineSupervisorDeps, type EngineState, type EngineChild } from "./engine/supervisor.ts";
export { createEngineClient, EngineHttpError, type EngineClient, type EngineClientDeps, type EngineHealth } from "./engine/client.ts";
export { createEventStream, createSseParser, parseWireEvent, SSE_MAX_EVENT_CHARS, type EventStream, type EventStreamDeps, type WireEvent, type SseMessage } from "./engine/events.ts";
export {
  runEngineHost, startFunction, checkStartResult, startOptionsFromEnv, HOST_ENV, DEFAULT_ENGINE_MODULE,
  type EngineHostDeps, type EngineRefusal, type HostToShell, type ShellToHost, type ParentPortLike,
} from "./engine/host.ts";
export { engineEnv, resourceRoots, type ResourceRoots } from "./engine/env.ts";
export { createStatusModel, engineLine, engineFailureText, STATUS_EVENT_TYPES, type StatusModel, type StatusModelDeps, type StatusView, type TrayLevel } from "./status.ts";
export { createPcControlTracker, pcStateOf, HOST_CONTROL_EVENT, PC_CONTROL_EVENT_TYPES, PC_FREE, type PcControlTracker, type PcControlState } from "./pc-control.ts";
export { createPresenceReporter, PRESENCE_INTERVAL_MS, type PresenceReporter, type PresenceReporterDeps, type PresenceProbes } from "./presence.ts";
export { createKeepAwake, type KeepAwake, type KeepAwakeDeps, type PowerSaveBlockerLike } from "./keep-awake.ts";
export { createNeedsYouNotifier, NOTIFICATION_EVENT_TYPES, type NeedsYouNotifier, type NeedsYouNotifierDeps, type DesktopNotice } from "./notifications.ts";
export {
  createStopAll, createResumeAll, createHostStop,
  type StopAllDeps, type StopAllOutcome, type ResumeAllOutcome, type HostStopDeps, type HostStopOutcome,
} from "./stop-all.ts";
export { createStopHotkey, hotkeyProblemText, type StopHotkey, type StopHotkeyDeps, type HotkeyStatus, type HotkeyProblem } from "./hotkey/index.ts";
export { parseHotkey, formatHotkey, toElectronAccelerator, toWin32Bindings, type Hotkey, type Win32Binding } from "./hotkey/parse.ts";
export { createWin32HotkeyHelper, parseHelperLine, type Win32HotkeyDeps, type Win32HotkeyHelper } from "./hotkey/win32-helper.ts";
export { createTrayController, trayMenuTemplate, trayTooltip, type TrayController, type TrayDeps, type TrayActions, type TrayExtras } from "./ui/tray.ts";
export { createPcControlIndicator, indicatorBounds, indicatorText, indicatorWindowOptions, type PcControlIndicator, type IndicatorDeps } from "./ui/indicator.ts";
export {
  createMainWindowController, isExternalWebUrl, isSameOrigin, mainWindowOptions, resolveTheme, restoreBounds, WINDOW_DEFAULT,
  type MainWindowController, type MainWindowDeps, type WindowBounds,
} from "./ui/window.ts";
export { createPermissionPolicy, ALLOWED_PERMISSIONS, type PermissionPolicy } from "./ui/permissions.ts";
export { indicatorPage, placeholderPage, escapeHtml, SHELL_ACTION, INDICATOR_COLORS, THEME_COLORS, type ShellTheme } from "./ui/html.ts";
export { drawBadge, encodePng, trayIconPngs, LEVEL_COLORS } from "./ui/icons.ts";
export { createAutostart, planAutostart, scheduledTaskInstalled, type Autostart, type AutostartDeps, type AutostartPlan } from "./autostart.ts";
export { claimSingleInstance } from "./single-instance.ts";
export { createDesktopPrefs, type DesktopPrefs, type DesktopPrefsData } from "./prefs.ts";
export { resolveDesktopConfig, parsePort, DEFAULT_STOP_HOTKEY, DESKTOP_ENV, HIDDEN_ARG, type DesktopConfig } from "./config.ts";
export { missingResources, EXTRA_RESOURCES } from "./packaging.ts";
export { createTranslator, pickLocale, type Translate, type DesktopLocale } from "./i18n.ts";
export { createFileLog, redact, silentLog, errorText, type Log, type FileLog, type FileLogDeps } from "./log.ts";
