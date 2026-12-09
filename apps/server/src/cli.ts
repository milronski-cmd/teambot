import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ENV, SESSION_TOKEN_FILE, type EngineStartOptions, type EngineStartResult } from "@teambot/contracts";
import { attachFileLog, resolveEngineOptions, startEngineWith, type EngineExtras } from "./engine.ts";
import { createTranslator, detectLocale, type Translate } from "./i18n.ts";
import { pidAlive, probeHealth, readLock } from "./lock.ts";
import { currentUser, EXIT_FATAL_CONFIG, installService, isRegistered, launcherPath, startDetached, startupFolder, uninstallService, type ExecFn } from "./service-windows.ts";

export const MAIN_ENTRY = fileURLToPath(new URL("./main.ts", import.meta.url));

export interface CliDeps {
  argv: string[];
  env: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  out?: (line: string) => void;
  err?: (line: string) => void;
  exec?: ExecFn;
  fetch?: typeof fetch;
  spawnDetached?: (cmd: string, args: string[]) => void;
  /** Resolves when the process should stop (signals). Default: SIGINT, SIGTERM, SIGBREAK. */
  waitForStop?: (stop: () => void) => void;
  start?: (opts: EngineStartOptions, extra?: EngineExtras) => Promise<EngineStartResult>;
  nodePath?: string;
  t?: Translate;
}

/**
 * teambot serve [--port N] [--host ADDR] [--fake] [--dev] [--service]
 * teambot service install [--start] | uninstall | start | stop | status
 * Returns the process exit code.
 */
export async function runCli(deps: CliDeps): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const t = deps.t ?? createTranslator(detectLocale(deps.env));
  const home = resolveEngineOptions({}, deps.env).home;
  const platform = deps.platform ?? process.platform;
  const { values, positionals } = parseArgs({
    args: deps.argv,
    allowPositionals: true,
    strict: false,
    options: { port: { type: "string" }, host: { type: "string" }, fake: { type: "boolean" }, dev: { type: "boolean" }, service: { type: "boolean" }, start: { type: "boolean" } },
  });
  const [cmd, sub] = positionals;

  if (cmd === "serve") {
    const launchedBy = values.service === true ? "service" : values.dev === true ? "dev" : "cli";
    return serveCommand(deps, { home, t, out, err, port: values.port, host: values.host, fake: values.fake === true, launchedBy });
  }

  if (cmd === "service") {
    if (platform !== "win32") {
      err(t("windowsOnly"));
      return 1;
    }
    const exec = deps.exec;
    const fetchFn = deps.fetch ?? fetch;
    const startupDir = startupFolder(deps.env);
    const startup = startupDir ? { startupDir } : {};
    switch (sub) {
      case "install": {
        const env: Record<string, string> = { [ENV.home]: home };
        for (const key of [ENV.port, ENV.resourcesDir, ENV.webDist]) if (deps.env[key]) env[key] = deps.env[key];
        if (deps.env.TEAMBOT_LOCALE) env.TEAMBOT_LOCALE = deps.env.TEAMBOT_LOCALE;
        const user = currentUser(deps.env);
        const res = await installService({
          home,
          ...(exec ? { exec } : {}),
          ...(user ? { user } : {}),
          ...startup,
          launch: { nodePath: deps.nodePath ?? process.execPath, entry: MAIN_ENTRY, args: ["serve", "--service"], workingDir: home, env },
        });
        if (!res.ok) {
          err(t("installFailed", { detail: res.detail }));
          return 1;
        }
        out(res.mode === "startup-folder" ? t("installedStartup", { path: res.detail }) : t("installed", { task: res.detail }));
        if (values.start === true && !(await runningInfo(home, fetchFn))) {
          startDetached({ home, ...(deps.spawnDetached ? { spawnDetached: deps.spawnDetached } : {}) });
          out(t("started"));
        }
        return 0;
      }
      case "uninstall": {
        await stopRunning(home, fetchFn);
        const res = await uninstallService({ home, ...startup, ...(exec ? { exec } : {}) });
        if (!res.ok) {
          err(t("uninstallFailed", { detail: res.detail }));
          return 1;
        }
        out(t("uninstalled"));
        return 0;
      }
      case "start": {
        const running = await runningInfo(home, fetchFn);
        if (running) {
          out(t("alreadyRunning", { pid: running.pid, port: running.port ?? "?" }));
          return 0;
        }
        if (!existsSync(launcherPath(home))) {
          err(t("notInstalled"));
          return 1;
        }
        startDetached({ home, ...(deps.spawnDetached ? { spawnDetached: deps.spawnDetached } : {}) });
        out(t("started"));
        return 0;
      }
      case "stop": {
        if (!(await stopRunning(home, fetchFn))) out(t("notRunning"));
        else out(t("stopped"));
        return 0;
      }
      case "status": {
        const registered = await isRegistered({ ...startup, ...(exec ? { exec } : {}) });
        const running = await runningInfo(home, fetchFn);
        out(t("statusRegistered", { value: t(registered ? "yes" : "no") }));
        out(t("statusRunning", { value: running ? `${t("yes")} (pid ${running.pid}, http://127.0.0.1:${running.port})` : t("no") }));
        return 0;
      }
    }
  }
  if (cmd && cmd !== "help") err(t("unknownCommand", { cmd: [cmd, sub].filter(Boolean).join(" ") }));
  out(t("usage"));
  return cmd && cmd !== "help" ? 1 : 0;
}

async function serveCommand(
  deps: CliDeps,
  o: { home: string; t: Translate; out: (l: string) => void; err: (l: string) => void; port: unknown; host: unknown; fake: boolean; launchedBy: EngineStartOptions["launchedBy"] },
): Promise<number> {
  if (o.launchedBy === "service") attachFileLog(join(o.home, "logs"));
  const port = typeof o.port === "string" ? Number(o.port) : resolveEngineOptions({ home: o.home }, deps.env).port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    o.err(o.t("usage"));
    return EXIT_FATAL_CONFIG;
  }
  let requestStop: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (requestStop = resolve));
  const start = deps.start ?? startEngineWith;
  const res = await start(
    {
      home: o.home,
      port,
      ...(typeof o.host === "string" ? { host: o.host } : {}),
      fake: o.fake,
      version: packageVersion(),
      launchedBy: o.launchedBy,
    },
    { env: deps.env, onStopped: () => requestStop() },
  );
  if (!res.ok) {
    if (res.reason === "already-running") {
      const holder = readLock(join(o.home, "engine.lock"));
      o.out(o.t("alreadyRunning", { pid: holder?.pid ?? "?", port: res.port ?? holder?.port ?? "?" }));
      return 0;
    }
    o.err(o.t("portInUse", { port: res.port ?? port }));
    return EXIT_FATAL_CONFIG;
  }
  o.out(o.t("listening", { url: res.engine.url }));
  if (o.fake) o.out(o.t("fakeMode"));

  (deps.waitForStop ?? onSignals)(() => requestStop());
  await stopped;
  o.out(o.t("stopping"));
  await res.engine.stop();
  o.out(o.t("stopped"));
  return 0;
}

function onSignals(stop: () => void): void {
  for (const sig of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.once(sig, stop);
}

async function runningInfo(home: string, fetchFn: typeof fetch) {
  const info = readLock(join(home, "engine.lock"));
  if (!info || !pidAlive(info.pid)) return undefined;
  return (await probeHealth(info, fetchFn)) ? info : undefined;
}

/** Graceful stop through the local API (session token from disk); falls back to ending the process. */
async function stopRunning(home: string, fetchFn: typeof fetch): Promise<boolean> {
  const info = await runningInfo(home, fetchFn);
  if (!info) return false;
  try {
    const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8").trim();
    const res = await fetchFn(`http://127.0.0.1:${info.port}/api/v1/system/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      for (let i = 0; i < 50 && pidAlive(info.pid); i++) await new Promise((r) => setTimeout(r, 100));
      if (!pidAlive(info.pid)) return true;
    }
  } catch {
    // Fall through to ending the process.
  }
  try {
    process.kill(info.pid);
  } catch {
    // Already gone.
  }
  return true;
}

function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}
