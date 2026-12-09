import { app, BrowserWindow, Menu, nativeTheme, Notification, Tray, globalShortcut, nativeImage, powerMonitor, powerSaveBlocker, screen, session, shell, utilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SESSION_COOKIE } from "@teambot/contracts";
import { createAutostart, scheduledTaskInstalled } from "./autostart.ts";
import { DESKTOP_ENV, HIDDEN_ARG, resolveDesktopConfig } from "./config.ts";
import { createDesktopApp, type DesktopApp } from "./desktop-app.ts";
import { createEngineClient } from "./engine/client.ts";
import { engineEnv, resourceRoots } from "./engine/env.ts";
import { createEngineSupervisor } from "./engine/supervisor.ts";
import { createStopHotkey } from "./hotkey/index.ts";
import { createWin32HotkeyHelper } from "./hotkey/win32-helper.ts";
import { createTranslator, pickLocale, type DesktopLocale, type Translate } from "./i18n.ts";
import { createFileLog, errorText } from "./log.ts";
import type { DesktopNotice } from "./notifications.ts";
import { createDesktopPrefs } from "./prefs.ts";
import { claimSingleInstance } from "./single-instance.ts";
import { createPcControlIndicator, type IndicatorWindowLike } from "./ui/indicator.ts";
import { encodePng, drawBadge, LEVEL_COLORS } from "./ui/icons.ts";
import { createPermissionPolicy } from "./ui/permissions.ts";
import { createTrayController } from "./ui/tray.ts";
import { createMainWindowController, resolveTheme, type MainWindowLike } from "./ui/window.ts";

/** Must equal appId in electron-builder.yml: Windows ties toasts and the taskbar to it. */
const APP_ID = "app.teambot.v5";
/** getSystemIdleState needs a threshold; only its "locked" answer is used. */
const LOCK_PROBE_THRESHOLD_S = 60;

const here = dirname(fileURLToPath(import.meta.url));
const bundled = import.meta.url.endsWith(".mjs");
/** The shell's own resources (the hotkey helper): resources/ in the installed app, apps/desktop/resources in dev. */
const shellResources = app.isPackaged ? process.resourcesPath : join(here, "..", "resources");

const config = resolveDesktopConfig({ env: process.env, argv: process.argv });
const log = createFileLog({ file: join(config.logsDir, "desktop.log"), echo: !app.isPackaged });
const engineLog = createFileLog({ file: join(config.logsDir, "engine.log"), echo: !app.isPackaged });

process.on("uncaughtException", (err) => log.error("uncaught exception in shell", err));
process.on("unhandledRejection", (err) => log.error("unhandled rejection in shell", err));
process.on("exit", () => {
  log.flushSync();
  engineLog.flushSync();
});

const childEnv = () =>
  engineEnv({
    base: process.env,
    config,
    roots: resourceRoots({ packaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: join(here, "..") }),
    version: app.getVersion(),
    engineModule: bundled && !process.env[DESKTOP_ENV.engineModule] ? pathToFileURL(join(here, "server.mjs")).href : config.engineModule,
  });

const notifications = new Set<Notification>();
function showNotice(n: DesktopNotice, onClick?: () => void): void {
  if (!Notification.isSupported()) return;
  const note = new Notification({ title: n.title, body: n.body, urgency: n.urgent ? "critical" : "normal" });
  notifications.add(note);
  const forget = () => notifications.delete(note);
  note.on("click", () => {
    forget();
    onClick?.();
  });
  note.on("close", forget);
  note.on("failed", forget);
  if (notifications.size > 20) notifications.delete(notifications.values().next().value as Notification);
  note.show();
}

function windowIcon() {
  const png = encodePng(drawBadge(64, LEVEL_COLORS.idle), 64, 64);
  return nativeImage.createFromBuffer(png);
}

async function main(): Promise<void> {
  app.setPath("userData", config.profileDir);
  app.setAppUserModelId(app.isPackaged ? APP_ID : process.execPath);
  let desktop: DesktopApp | undefined;
  const ok = claimSingleInstance({
    app,
    onSecondInstance: (argv) => {
      if (!argv.includes(HIDDEN_ARG)) desktop?.showWindow();
    },
  });
  if (!ok) return;

  await app.whenReady();
  if (app.isPackaged) Menu.setApplicationMenu(null);
  const permissions = createPermissionPolicy({ baseUrl: config.baseUrl });
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => callback(permissions.request(permission, details.requestingUrl || wc.getURL())));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) => permissions.check(permission, requestingOrigin));
  app.on("web-contents-created", (_e, wc) => {
    wc.on("will-attach-webview", (ev) => ev.preventDefault());
  });

  let locale: DesktopLocale = pickLocale(app.getLocale());
  let translate: Translate = createTranslator({ locale });
  const t: Translate = (key, vars) => translate(key, vars);

  const prefs = createDesktopPrefs({ file: join(config.home, "desktop.json") });
  const client = createEngineClient({ baseUrl: config.baseUrl, home: config.home });
  const supervisor = createEngineSupervisor({
    client,
    log,
    requestShutdown: () => client.shutdown(),
    externalWaitMs: () => desktop?.externalWaitMs() ?? 0,
    fork: () => {
      const entry = join(here, bundled ? "engine-host.mjs" : "engine-host.ts");
      const child = utilityProcess.fork(entry, [], { env: childEnv(), stdio: "pipe", serviceName: "TeamBot Engine" });
      // Without a listener an "error" event would throw in the shell's main process; "exit" follows it anyway.
      child.on("error", (type, location) => engineLog.raw(`engine utility process ${type} at ${location}\n`));
      child.stdout?.on("data", (d: Buffer) => engineLog.raw(String(d)));
      child.stderr?.on("data", (d: Buffer) => engineLog.raw(String(d)));
      return child;
    },
  });

  const hotkeyScript = join(shellResources, "win-hotkey.ps1");
  const autostart = createAutostart({
    app,
    prefs,
    platform: process.platform,
    manage: config.manageLoginItem,
    taskInstalled: () => scheduledTaskInstalled({ spawn, name: config.engineTaskName, platform: process.platform }),
  });
  desktop = createDesktopApp({
    config,
    t,
    log,
    client,
    supervisor,
    prefs,
    autostart,
    notify: showNotice,
    setLocale: (l) => {
      if (l === locale) return false;
      locale = l;
      translate = createTranslator({ locale: l });
      return true;
    },
    presence: {
      idleSeconds: () => powerMonitor.getSystemIdleTime(),
      isLocked: () => powerMonitor.getSystemIdleState(LOCK_PROBE_THRESHOLD_S) === "locked",
    },
    powerSave: {
      start: () => powerSaveBlocker.start("prevent-app-suspension"),
      stop: (id) => powerSaveBlocker.stop(id),
    },
    openLogs: () => void shell.openPath(config.logsDir),
    exit: () => {
      void Promise.all([log.flush(), engineLog.flush()]).finally(() => app.exit(0));
    },
    createTray: (actions, extras) =>
      createTrayController({
        createTray: (image) => new Tray(image),
        buildMenu: (template) => Menu.buildFromTemplate(template),
        imageFromPng: (png, scaleFactor) => nativeImage.createFromBuffer(png, { scaleFactor }),
        addRepresentation: (image, png, scaleFactor) => image.addRepresentation({ scaleFactor, buffer: png }),
        t,
        actions,
        extras,
      }),
    createWindow: (hooks) =>
      createMainWindowController({
        createWindow: (options) => new BrowserWindow(options) as unknown as MainWindowLike,
        openExternal: (url) => void shell.openExternal(url),
        prepareSession: async () => {
          const token = await client.token();
          if (token) await session.defaultSession.cookies.set({ url: config.baseUrl, name: SESSION_COOKIE, value: token, httpOnly: true, sameSite: "strict" });
        },
        bounds: {
          load: () => prefs.get().window,
          save: (b) => void prefs.update({ window: b }),
          workAreas: () => screen.getAllDisplays().map((d) => d.workArea),
        },
        baseUrl: config.baseUrl,
        t,
        lang: locale,
        isQuitting: () => desktop?.isQuitting() ?? false,
        icon: windowIcon(),
        theme: () => resolveTheme(prefs.get().theme, nativeTheme.shouldUseDarkColors),
        ...hooks,
      }),
    createIndicator: (hooks) =>
      createPcControlIndicator({
        createWindow: (options) => new BrowserWindow(options) as unknown as IndicatorWindowLike,
        workArea: () => screen.getPrimaryDisplay().workArea,
        t,
        lang: locale,
        ...hooks,
      }),
    createHotkey: (onPress, onChange) =>
      createStopHotkey({
        globalShortcut,
        onPress,
        onChange,
        log,
        ...(process.platform === "win32" && existsSync(hotkeyScript)
          ? { win32: (bindings, onHotkey, onExit) => createWin32HotkeyHelper({ spawn, scriptPath: hotkeyScript, parentPid: process.pid, bindings, onHotkey, onExit, log }) }
          : {}),
      }),
  });
  powerMonitor.on("lock-screen", () => desktop?.setScreenLocked(true));
  powerMonitor.on("unlock-screen", () => desktop?.setScreenLocked(false));
  powerMonitor.on("resume", () => desktop?.systemResumed());
  nativeTheme.on("updated", () => desktop?.systemThemeChanged());
  app.on("window-all-closed", () => {
    // the shell lives in the tray; only the tray's Quit ends it
  });
  app.on("before-quit", (e) => {
    if (desktop?.isQuitting()) return;
    e.preventDefault();
    void desktop?.quit();
  });

  try {
    await desktop.start();
  } catch (err) {
    log.error(`shell start failed: ${errorText(err)}`);
  }
}

void main();
