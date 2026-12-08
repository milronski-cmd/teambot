/**
 * @teambot/desktop: the Electron shell. src/main.ts is the Electron entry; these factories are what it wires
 * together, exported for tests and for integration (each takes one deps object).
 */
export { createDesktopApp, SHELL_EVENT_TYPES, type DesktopApp, type DesktopAppDeps } from "./desktop-app.ts";
export { createEngineSupervisor, type EngineSupervisor, type EngineSupervisorDeps, type EngineState, type EngineChild } from "./engine/supervisor.ts";
export { createEngineClient, StopAllResult, EngineHttpError, type EngineClient, type EngineClientDeps, type EngineHealth } from "./engine/client.ts";
export { createEventStream, createSseParser, parseWireEvent, type EventStream, type EventStreamDeps, type WireEvent, type SseMessage } from "./engine/events.ts";
export { runEngineHost, pickStart, startOptionsFromEnv, unwrapStartResult, START_EXPORTS, type EngineHostDeps, type EngineStartOptions, type EngineHandle, type EngineStart, type HostToShell, type ShellToHost } from "./engine/host.ts";
export { createStatusModel, engineLine, STATUS_EVENT_TYPES, type StatusModel, type StatusModelDeps, type StatusView, type TrayLevel } from "./status.ts";
export { createPcControlTracker, HOST_CONTROL_EVENT, HOST_READ_TOOLS, isHostTool, PC_CONTROL_EVENT_TYPES, type PcControlTracker, type PcControlState } from "./pc-control.ts";
export { createNeedsYouNotifier, NOTIFICATION_EVENT_TYPES, type NeedsYouNotifier, type NeedsYouNotifierDeps, type DesktopNotice } from "./notifications.ts";
export { createStopAll, type StopAllDeps, type StopAllOutcome } from "./stop-all.ts";
export { createStopHotkey, hotkeyProblemText, type StopHotkey, type StopHotkeyDeps, type HotkeyStatus, type HotkeyProblem } from "./hotkey/index.ts";
export { parseHotkey, formatHotkey, toElectronAccelerator, toWin32Bindings, type Hotkey, type Win32Binding } from "./hotkey/parse.ts";
export { createWin32HotkeyHelper, parseHelperLine, type Win32HotkeyDeps, type Win32HotkeyHelper } from "./hotkey/win32-helper.ts";
export { createTrayController, trayMenuTemplate, trayTooltip, type TrayController, type TrayDeps, type TrayActions } from "./ui/tray.ts";
export { createPcControlIndicator, indicatorBounds, indicatorWindowOptions, type PcControlIndicator, type IndicatorDeps } from "./ui/indicator.ts";
export { createMainWindowController, isExternalWebUrl, isSameOrigin, mainWindowOptions, type MainWindowController, type MainWindowDeps } from "./ui/window.ts";
export { indicatorPage, placeholderPage, escapeHtml, SHELL_ACTION } from "./ui/html.ts";
export { drawBadge, encodePng, trayIconPngs, LEVEL_COLORS } from "./ui/icons.ts";
export { createAutostart, planAutostart, scheduledTaskInstalled, type Autostart, type AutostartDeps, type AutostartPlan } from "./autostart.ts";
export { claimSingleInstance } from "./single-instance.ts";
export { createDesktopPrefs, type DesktopPrefs, type DesktopPrefsData } from "./prefs.ts";
export { resolveDesktopConfig, parsePort, DEFAULT_ENGINE_PORT, DEFAULT_ENGINE_TASK, DEFAULT_STOP_HOTKEY, HIDDEN_ARG, type DesktopConfig } from "./config.ts";
export { createTranslator, pickLocale, type Translate, type DesktopLocale } from "./i18n.ts";
export { createFileLog, redact, silentLog, type Log } from "./log.ts";
