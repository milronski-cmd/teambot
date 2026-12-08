import { app, BrowserWindow, Menu, Notification, Tray, globalShortcut, nativeImage, screen, session, shell, utilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAutostart, scheduledTaskInstalled } from "./autostart.ts";
import { HIDDEN_ARG, resolveDesktopConfig } from "./config.ts";
import { createDesktopApp, type DesktopApp } from "./desktop-app.ts";
import { createEngineClient } from "./engine/client.ts";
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
import { createTrayController } from "./ui/tray.ts";
import { createMainWindowController, type MainWindowLike } from "./ui/window.ts";

/** Must equal appId in electron-builder.yml: Windows ties toasts and the taskbar to it. */
const APP_ID = "app.teambot.v5";
const SESSION_COOKIE = "tb_session";
const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen"]);

const here = dirname(fileURLToPath(import.meta.url));
const bundled = import.meta.url.endsWith(".mjs");
const resourcesDir = app.isPackaged ? process.resourcesPath : join(here, "..", "resources");

const config = resolveDesktopConfig({ env: process.env, argv: process.argv });
const log = createFileLog({ file: join(config.logsDir, "desktop.log"), echo: !app.isPackaged });
const engineLog = createFileLog({ file: join(config.logsDir, "engine.log"), echo: !app.isPackaged });

process.on("uncaughtException", (err) => log.error("uncaught exception in shell", err));
process.on("unhandledRejection", (err) => log.error("unhandled rejection in shell", err));

function engineEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env["TEAMBOT_HOME"] = config.home;
  env["TEAMBOT_PORT"] = String(config.port);
  env["TEAMBOT_HOST"] = config.host;
  env["TEAMBOT_VERSION"] = app.getVersion();
  env["TEAMBOT_LAUNCHED_BY"] = "desktop";
  env["TEAMBOT_ENGINE_MODULE"] = bundled && !process.env["TEAMBOT_ENGINE_MODULE"] ? pathToFileURL(join(here, "server.mjs")).href : config.engineModule;
  if (app.isPackaged) {
    env["TEAMBOT_WEB_DIST"] = join(process.resourcesPath, "web");
    env["TEAMBOT_RESOURCES_DIR"] = process.resourcesPath;
  }
  return env;
}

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
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(ALLOWED_PERMISSIONS.has(permission)));
  app.on("web-contents-created", (_e, wc) => {
    wc.on("will-attach-webview", (ev) => ev.preventDefault());
  });

  let translate: Translate = createTranslator({ locale: pickLocale(app.getLocale()) });
  let locale: DesktopLocale = pickLocale(app.getLocale());
  const t: Translate = (key, vars) => translate(key, vars);

  const prefs = createDesktopPrefs({ file: join(config.home, "desktop.json") });
  const client = createEngineClient({ baseUrl: config.baseUrl, home: config.home });
  const supervisor = createEngineSupervisor({
    client,
    log,
    externalWaitMs: () => desktop?.externalWaitMs() ?? 0,
    fork: () => {
      const entry = join(here, bundled ? "engine-host.mjs" : "engine-host.ts");
      const child = utilityProcess.fork(entry, [], { env: engineEnv(), stdio: "pipe", serviceName: "TeamBot Engine" });
      // Without a listener an "error" event would throw in the shell's main process; "exit" follows it anyway.
      child.on("error", (type, location) => engineLog.raw(`engine utility process ${type} at ${location}\n`));
      child.stdout?.on("data", (d: Buffer) => engineLog.raw(String(d)));
      child.stderr?.on("data", (d: Buffer) => engineLog.raw(String(d)));
      return child;
    },
  });

  const hotkeyScript = join(resourcesDir, "win-hotkey.ps1");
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
      if (l === locale) return;
      locale = l;
      translate = createTranslator({ locale: l });
    },
    openLogs: () => void shell.openPath(config.logsDir),
    exit: () => app.exit(0),
    createTray: (actions) =>
      createTrayController({
        createTray: (image) => new Tray(image),
        buildMenu: (template) => Menu.buildFromTemplate(template),
        imageFromPng: (png, scaleFactor) => nativeImage.createFromBuffer(png, { scaleFactor }),
        addRepresentation: (image, png, scaleFactor) => image.addRepresentation({ scaleFactor, buffer: png }),
        t,
        actions,
        openAtLogin: () => autostart.enabled(),
      }),
    createWindow: (hooks) =>
      createMainWindowController({
        createWindow: (options) => new BrowserWindow(options) as unknown as MainWindowLike,
        openExternal: (url) => void shell.openExternal(url),
        prepareSession: async () => {
          const token = await client.token();
          if (token) await session.defaultSession.cookies.set({ url: config.baseUrl, name: SESSION_COOKIE, value: token, httpOnly: true, sameSite: "strict" });
        },
        baseUrl: config.baseUrl,
        t,
        lang: locale,
        isQuitting: () => desktop?.isQuitting() ?? false,
        icon: windowIcon(),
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
